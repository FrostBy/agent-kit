'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { validate, install, doctor, capture } = require('../src/setup/wsl');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-wsl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { USERPROFILE: root, HOME: root, PL_PROXY: 'http://user:secret@example.invalid:8080', WSLENV: 'KEEP/u:PL_PROXY/w' };
  const calls = [], logs = [];
  const exec = (command, args, options) => { calls.push({ command, args, options }); return args[0] === '--list' ? 'pl\r\n' : ''; };
  const profile = [{ distro: 'pl', user: 'frost', proxyEnv: 'PL_PROXY', launchers: { 'agy-pl': '$HOME/.local/bin/agy-pl' } }];
  const bin = path.join(root, '.local', 'bin');
  return { root, env, calls, logs, exec, profile, bin, options: { env, exec, log: value => logs.push(value) } };
}

test('WSL validation rejects shell input, duplicate launcher destinations and unsafe source', () => {
  for (const profile of [null, [{}], [{ distro: 'pl&bad', launchers: { 'agy-pl': '/bin/agy' } }], [{ distro: 'pl', launchers: { 'agy-pl': '/bin/$(bad)' } }], [{ distro: 'pl', launchers: { 'agy-pl': '$HOME/../bin/agy' } }], [{ distro: 'pl', proxyEnv: 'A=B', launchers: { 'agy-pl': '/bin/agy' } }], [{ distro: 'pl', source: { file: 'relative', location: '/tmp/pl' }, launchers: { 'agy-pl': '/bin/agy' } }]]) assert.throws(() => validate(profile));
  assert.throws(() => validate([{ distro: 'one', launchers: { 'agy-pl': '/bin/agy' } }, { distro: 'two', launchers: { 'agy-pl': '/bin/agy' } }]));
});

test('WSL install writes secret-free routes and forwards arguments and proxy environment at runtime', t => {
  const f = fixture(t);
  install(f.profile, f.options);
  const cmd = fs.readFileSync(path.join(f.bin, 'agy-pl.cmd'), 'utf8');
  const shim = fs.readFileSync(path.join(f.bin, 'agy-pl.wsl.cjs'), 'utf8');
  const wrapper = f.calls.find(call => call.options.input)?.options.input;
  assert.match(wrapper, /exec "\$HOME"\/'\.local\/bin\/agy-pl' "\$@"/);
  assert.match(wrapper, /PL_PROXY:\?Required proxy/);
  for (const value of [cmd, shim, wrapper, JSON.stringify(capture({ env: f.env })), f.logs.join('\n')]) assert.ok(!value.includes(f.env.PL_PROXY));
  assert.deepEqual(capture({ env: f.env }), f.profile);
  let spawned, status;
  vm.runInNewContext(shim, {
    require: () => ({ spawnSync: (...args) => { spawned = args; return { status: 7 }; } }),
    process: { env: f.env, argv: ['node', 'shim', 'a b', '"quoted"', '$(untouched)'], exit: value => { status = value; } }, console
  });
  assert.equal(spawned[0], 'wsl.exe');
  assert.deepEqual(Array.from(spawned[1]).slice(-3), ['a b', '"quoted"', '$(untouched)']);
  assert.equal(spawned[2].env.WSLENV, 'KEEP/u:PL_PROXY/u');
  assert.equal(spawned[2].env.PL_PROXY, f.env.PL_PROXY);
  assert.equal(status, 7);
  assert.ok(doctor(f.profile, f.options).every(check => check.ok));
  fs.unlinkSync(path.join(f.bin, 'agy-pl.wsl.cjs'));
  assert.equal(doctor(f.profile, f.options).find(check => check.name === 'wsl:agy-pl').ok, false);
});

test('WSL fails closed for missing proxy or selected executable and redacts executor failures', t => {
  const f = fixture(t);
  assert.throws(() => install(f.profile, { ...f.options, env: { USERPROFILE: f.root } }), /Missing WSL proxy environment variable: PL_PROXY/);
  assert.equal(f.calls.length, 0);
  assert.throws(() => install(f.profile, { ...f.options, exec: () => { throw Error(f.env.PL_PROXY); } }), error => !error.message.includes('secret') && /WSL command failed/.test(error.message));
  assert.throws(() => install(f.profile, { ...f.options, exec: (_, args) => { if (args[0] === '--list') return 'pl'; throw Error('missing target'); } }));
  assert.equal(fs.existsSync(f.bin), false);
  assert.equal(doctor(f.profile, { ...f.options, exec: () => { throw Error(f.env.PL_PROXY); } })[0].ok, false);
});

test('WSL provisions catalog or imported distros without a direct-network fallback', t => {
  const f = fixture(t);
  const profile = [{ distro: 'Ubuntu', launchers: { 'codex-pl': '~/bin/codex-pl' } }, { distro: 'custom', source: { file: path.join(f.root, 'custom.tar'), location: path.join(f.root, 'distro') }, launchers: { 'agy-pl': '~/bin/agy-pl' } }];
  install(profile, { ...f.options, exec: (command, args, options) => { f.calls.push({ command, args, options }); return ''; } });
  assert.ok(f.calls.some(call => call.args.join(' ') === '--install --distribution Ubuntu --no-launch'));
  assert.ok(f.calls.some(call => call.args[0] === '--import' && call.args[1] === 'custom' && call.args[3] === profile[1].source.file));
  assert.ok(!f.calls.some(call => call.args.includes('npm') || call.args.includes('curl')));
});

test('WSL capture reads supported legacy routes, separates users and preserves existing launchers', t => {
  const f = fixture(t);
  fs.mkdirSync(f.bin, { recursive: true });
  const legacy = '@echo off\r\nwsl.exe -d pl -u frost --cd "%LWD%" --exec /home/frost/.local/bin/codex-pl %*\r\n';
  fs.writeFileSync(path.join(f.bin, 'codex-pl.cmd'), legacy);
  fs.writeFileSync(path.join(f.bin, 'agy-pl.cmd'), '@echo off\nwsl.exe -d pl --cd "%LWD%" --exec /home/frost/.local/bin/agy-pl %*\n');
  fs.writeFileSync(path.join(f.bin, 'bad-pl.cmd'), 'echo secret\nwsl.exe -d pl --exec /bin/agy %* & echo secret\n');
  const captured = capture({ env: f.env });
  assert.deepEqual(captured, [{ distro: 'pl', launchers: { 'agy-pl': '/home/frost/.local/bin/agy-pl' } }, { distro: 'pl', user: 'frost', launchers: { 'codex-pl': '$HOME/.local/bin/codex-pl' } }]);
  install(captured, f.options);
  assert.equal(fs.readFileSync(path.join(f.bin, 'codex-pl.cmd'), 'utf8'), legacy);
  assert.equal(f.calls.filter(call => call.options.input).length, 0);
  assert.ok(doctor(captured, f.options).every(check => check.ok));
});

test('WSL managed updates are backed up, unrelated launchers retained, and dry-run does not write', t => {
  const f = fixture(t);
  install(f.profile, { ...f.options, dryRun: true });
  install([], f.options);
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(f.bin), false);
  fs.mkdirSync(f.bin, { recursive: true });
  fs.writeFileSync(path.join(f.bin, 'agy-pl.cmd'), 'old launcher');
  assert.throws(() => install(f.profile, f.options), /Refusing to overwrite existing launcher/);
  assert.equal(fs.readFileSync(path.join(f.bin, 'agy-pl.cmd'), 'utf8'), 'old launcher');
  fs.unlinkSync(path.join(f.bin, 'agy-pl.cmd'));
  install(f.profile, f.options);
  const original = fs.readFileSync(path.join(f.bin, 'agy-pl.cmd'), 'utf8');
  f.profile[0].launchers['agy-pl'] = '/opt/agy';
  install(f.profile, f.options);
  assert.equal(fs.readFileSync(path.join(f.bin, 'agy-pl.cmd.bak'), 'utf8'), original);
  const generic = [{ distro: 'pl', launchers: { 'agy-work': '/opt/agy', 'codex-ga': '/opt/codex', 'claude.example': '/opt/claude' } }];
  install(generic, f.options);
  assert.deepEqual(capture({ env: f.env }).filter(item => !item.user), generic);
});
