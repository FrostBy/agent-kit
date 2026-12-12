'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const tools = require('../src/setup/tools');
const { readManifest } = require('../scripts/codex/common');
const quiet = () => {};

test('tool selection rejects invalid ids before executing anything', () => {
  for (const ids of [null, 'codex', ['constructor'], ['git;whoami'], [1]]) {
    assert.throws(() => tools.install(ids, { exec: () => assert.fail('executed'), log: quiet }));
  }
  assert.deepEqual(tools.validate(['git', 'git', 'codex']), ['git', 'codex']);
});

for (const platform of ['linux', 'win32']) {
  test(`official CLI installers and pinned standalone Codex on ${platform}`, () => {
    const calls = [];
    const env = { HOME: '/tmp/test home;touch bad', USERPROFILE: 'C:\\test profile;whoami', PATH: 'original' };
    const ids = ['claude', 'codex', 'antigravity', 'kimi', 'opencode', 'git', 'uv', 'rust'];
    const results = tools.install(ids, { platform, env, exec: (...args) => calls.push(args), log: quiet });
    assert.equal(calls.length, ids.length);
    assert.ok(results.every(item => item.ok));
    const codex = calls.find(call => call[1].some(arg => arg.includes('chatgpt.com/codex/install')));
    assert.equal(codex[2].env.CODEX_RELEASE, readManifest().version);
    assert.equal(codex[2].env.CODEX_NON_INTERACTIVE, '1');
    if (platform === 'win32') assert.ok(codex[1].some(arg => arg.endsWith(`-Release ${readManifest().version}`)));
    for (const [command, args, options] of calls) {
      assert.equal(typeof command, 'string');
      assert.ok(args.every(arg => typeof arg === 'string'));
      assert.ok(args.every(arg => !arg.includes(env.HOME) && !arg.includes(env.USERPROFILE)));
      assert.equal(options.stdio, 'inherit');
      assert.match(options.env.PATH, /original$/);
    }
    assert.equal(env.PATH, 'original');
    if (platform === 'linux') assert.ok(calls.filter(call => call[0] === 'bash').every(call => call[1].includes('pipefail')));
    else {
      const git = calls.find(call => call[1].includes('Git.Git'));
      assert.equal(git[0], 'winget.exe');
      assert.ok(calls.some(call => call[1].some(arg => arg.includes('opencode-windows-$arch.zip'))));
    }
  });
}

test('dry run makes no commands, installs or profile changes', () => {
  const result = tools.install(['python', 'codex', 'git'], { dryRun: true, exec: () => assert.fail('executed'), log: quiet });
  assert.ok(result.every(item => /not executed/.test(item.detail)));
});

test('install propagates failure and stops subsequent installers', () => {
  let count = 0;
  assert.throws(() => tools.install(['claude', 'git'], { exec: () => { count++; throw new Error('network failed'); }, log: quiet }), /network failed/);
  assert.equal(count, 1);
});

test('Python provisions uv when missing and orders an explicitly selected uv first', () => {
  for (const ids of [['python'], ['python', 'uv']]) {
    const calls = [];
    tools.install(ids, { platform: 'linux', log: quiet, exec: (command, args) => {
      calls.push([command, args]);
      if (command === 'sh') throw new Error('not found');
    } });
    assert.ok(calls.some(call => call[0] === 'bash' && call[1].some(arg => arg.includes('astral.sh/uv/install.sh'))));
    assert.ok(calls.some(call => call[0] === 'uv' && JSON.stringify(call[1]) === JSON.stringify(['python', 'install', '3.11'])));
  }
});

test('existing Python 3.11+ needs no installation and uv-managed Python reaches the child PATH', () => {
  const result = tools.install(['python'], { platform: 'linux', log: quiet, exec: (command, args) => {
    assert.equal(command, 'python3');
    assert.match(args[1], /sys\.version_info < \(3, 11\)/);
    return '/opt/python/bin/python3';
  } });
  assert.match(result[0].detail, /already available/);
  const env = tools.toolEnv({ HOME: '/home/user', PATH: '/usr/bin' }, 'linux', (command, args) => {
    if (command !== 'uv') throw new Error('not found');
    assert.deepEqual(args, ['python', 'find', '>=3.11']);
    return '/home/user/.local/share/uv/python/cpython-3.11/bin/python3';
  });
  assert.match(env.PATH, /^\/home\/user\/\.local\/share\/uv\/python\/cpython-3\.11\/bin:/);
  assert.match(env.PATH, /\.cargo\/bin/);
});

test('doctor reports individual failures and checks cargo plus rustup', () => {
  const calls = [];
  const result = tools.doctor(['git', 'rust', 'codex'], { platform: 'linux', exec: (command, args) => {
    calls.push([command, args]);
    if (command === 'sh') return '/bin/' + args.at(-1);
    if (command === 'codex') throw new Error('broken executable');
    return 'version 1';
  } });
  assert.deepEqual(result.map(item => [item.name, item.ok]), [['git', true], ['rust', true], ['codex', false]]);
  assert.match(result.at(-1).detail, /broken executable/);
  assert.ok(calls.some(call => call[0] === 'rustup'));
});

test('capture resolves commands without launching agent CLIs or inspecting credentials', () => {
  const calls = [];
  const result = tools.capture({ platform: 'win32', exec: (command, args) => {
    calls.push([command, args]);
    if (command === 'where.exe' && ['codex', 'git', 'agy'].includes(args[0])) return 'C:\\bin\\' + args[0] + '.exe';
    throw new Error('not found');
  } });
  assert.deepEqual(result, ['codex', 'antigravity', 'git']);
  assert.ok(calls.every(call => !['claude', 'codex', 'agy', 'kimi', 'opencode'].includes(call[0])));
});

test('MSVC is Windows only and doctor uses its installed VC workload', () => {
  assert.throws(() => tools.install(['msvc'], { platform: 'linux', exec: () => assert.fail('executed'), log: quiet }), /only available on Windows/);
  const calls = [];
  tools.install(['msvc'], { platform: 'win32', exec: (...args) => calls.push(args), log: quiet });
  assert.ok(calls[0][1].includes('--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'));
  const result = tools.doctor(['msvc'], { platform: 'win32', exec: (command, args) => {
    assert.match(command, /vswhere\.exe$/);
    assert.ok(args.includes('Microsoft.VisualStudio.Component.VC.Tools.x86.x64'));
    return 'C:\\VS';
  } });
  assert.deepEqual(result, [{ name: 'msvc', ok: true, detail: 'C:\\VS' }]);
});
