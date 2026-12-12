'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { ROOT } = require('../scripts/codex/common');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-kit-roundtrip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'setup.json');
  function cli(home, ...args) {
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'), FIXTURE_KEY: 'replacement-credential' };
    return spawnSync(process.execPath, [path.join(ROOT, 'statusline.js'), ...args], { cwd: root, env, encoding: 'utf8' });
  }
  return { root, file, cli };
}

test('private profile round trip, dry run, backup, repeat install and doctor', t => {
  const { root, file, cli } = fixture(t);
  const old = path.join(root, 'old'), next = path.join(root, 'new');
  fs.mkdirSync(path.join(old, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(old, '.claude', 'skills', 'sample'), { recursive: true });
  fs.writeFileSync(path.join(old, '.claude', 'skills', 'sample', 'SKILL.md'), 'Review carefully');
  fs.writeFileSync(path.join(old, '.codex', 'auth.json'), 'private-auth');
  fs.writeFileSync(path.join(old, '.codex', 'config.toml'), 'model = "local"\n[mcp_servers.demo]\ncommand = "node"\n[mcp_servers.demo.env]\nFIXTURE_KEY = "actual-secret"\n');
  fs.writeFileSync(path.join(old, '.claude', 'settings.json'), JSON.stringify({ language: 'ru', env: { KEY: 'private-secret' } }));
  const exported = cli(old, 'export-profile', '--out', file, '--include-content');
  assert.equal(exported.status, 0, exported.stderr);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /private-auth|private-secret|actual-secret/);
  const profile = JSON.parse(text);
  profile.tools = [];
  profile.components = ['claude', 'antigravity', 'broker', 'sync', 'antigravity-sync'];
  profile.broker = { priority: ['codex', 'kimi'] };
  fs.writeFileSync(file, JSON.stringify(profile));
  const result = cli(next, 'install', '--profile', file, '--dry-run');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(next), false);
  fs.mkdirSync(path.join(next, '.claude'), { recursive: true });
  const settings = path.join(next, '.claude', 'settings.json');
  fs.writeFileSync(settings, '{"existing":true}');
  const installed = cli(next, 'install', '--profile', file);
  assert.equal(installed.status, 0, installed.stderr);
  const after = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.equal(after.existing, true);
  assert.equal(after.language, 'ru');
  assert(after.hooks.Stop.some(g => g.hooks.some(h => h.asyncRewake)));
  assert.match(after.statusLine.command, /statusline\.js/);
  assert.equal(fs.readFileSync(path.join(next, '.claude', 'skills', 'sample', 'SKILL.md'), 'utf8'), 'Review carefully');
  assert.match(fs.readFileSync(path.join(next, '.codex', 'config.toml'), 'utf8'), /replacement-credential/);
  const backup = fs.readdirSync(path.dirname(settings)).find(s => s.startsWith('settings.json.agent-kit-backup-'));
  assert.equal(fs.readFileSync(path.join(path.dirname(settings), backup), 'utf8'), '{"existing":true}');
  const again = cli(next, 'install', '--profile', file);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /Updated 0 profile files/);
  const doctor = cli(next, 'doctor', '--profile', file);
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  fs.unlinkSync(settings);
  assert.equal(cli(next, 'doctor', '--profile', file).status, 1);
  assert(!fs.existsSync(settings));
});

test('missing MCP variables skip only the dependent server, including through install.js', t => {
  const { root, file } = fixture(t);
  const home = path.join(root, 'target'), claude = path.join(home, 'work');
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: path.join(home, '.codex') };
  delete env.FIXTURE_MCP_AUTH;
  fs.writeFileSync(file, JSON.stringify({ version: 1, components: [], mcp: { claude: {
    ready: { command: 'node' }, waiting: { command: 'node', env: { KEY: '${FIXTURE_MCP_AUTH}' } }
  } } }));
  const install = () => spawnSync(process.execPath, [path.join(ROOT, 'install.js'), '--profile', file], { env, encoding: 'utf8' });
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Skipped MCP servers: waiting/);
  const servers = () => JSON.parse(fs.readFileSync(path.join(claude, '.claude.json'))).mcpServers;
  assert.deepEqual(Object.keys(servers()), ['ready']);
  env.FIXTURE_MCP_AUTH = 'replacement-value';
  const second = install();
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stdout, /replacement-value/);
  assert.equal(servers().waiting.env.KEY, 'replacement-value');
  assert(!fs.existsSync(path.join(home, '.claude.json')));
});

test('reject profile paths escaping the selected profile before writes', t => {
  const { root, file, cli } = fixture(t);
  const home = path.join(root, 'fake-home');
  fs.writeFileSync(file, JSON.stringify({ version: 1, components: ['claude'], files: { 'agents/skills/../../outside': 'bad' } }));
  const result = cli(home, 'install', '--profile', file);
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /Invalid profile content path/);
  assert(!fs.existsSync(home));
});
