'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { publish, load, isCrossPlatform } = require('../src/sources/antigravity');
const { renderNative } = require('../src/native');
const { render } = require('../src/render');
const { CODEX_DEFAULTS, DEFAULTS } = require('../src/config');

test('Antigravity worker appears only in its Codex owner footer while running', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-footer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = 'codex-owner', base = path.join(root, 'workers', 'neon-review');
  const state = { agent: 'antigravity', status: 'running', pid: process.pid,
    orchestrator: { agent: 'codex', id: owner }, launch: { model: 'gemini-4-neon-high', command: 'secret-command' } };
  const env = { CODEX_HOME: root };
  publish(base, state, env);
  const input = { harness: 'codex', session_id: owner };
  const source = load(input, () => true, root);
  assert.equal(source.agents[0].name, 'neon-review');
  assert.equal(source.agents[0].input.model.display_name, 'gemini-4-neon');
  assert.equal(source.agents[0].input.effort.level, 'high');
  const statusDir = path.join(root, 'agent-kit', 'broker-status', owner);
  assert.doesNotMatch(fs.readFileSync(path.join(statusDir, fs.readdirSync(statusDir)[0]), 'utf8'), /secret-command/);
  assert.equal(load({ ...input, session_id: 'another-owner' }, () => true, root), null);
  const snapshot = { schema_version: 1, cwd: root, session_id: owner, mode: 'auto', pr: { number: 42 },
    model: { id: 'gpt-test', display_name: 'GPT test' }, rows: 24 };
  const rows = await renderNative(snapshot, { ...CODEX_DEFAULTS, color: false, links: false }, Date.now(), {
    git: () => ({ mode: 'umbrella', root, repos: ['a', 'b', 'c'].map(name => ({ dir: path.join(root, name), branch: 'main', changed: 1, add: 2, del: 1 })) }),
    antigravity: accepts => load(input, accepts, root),
  });
  assert(rows.some(row => /antigravity neon-review gemini-4-neon high/.test(row)));
  assert(!rows.some(row => /ctx.*neon|neon.*ctx/.test(row)));
  assert(rows.some(row => row.includes('Σ +6 −3')));
  publish(base, { ...state, status: 'done' }, env);
  assert.equal(load(input, () => true, root), null);
});

test('Claude footer reads Antigravity worker from one-level scratchpad', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-claude-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'agents'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'neon.state.json'), JSON.stringify({ agent: 'antigravity', sessionId: 'native-session',
    status: 'running', pid: process.pid, launch: { model: 'gemini-4-neon-high' } }));
  const input = { scratchpad_dir: root, workspace: { project_dir: root } };
  const config = { ...DEFAULTS, color: false, links: false, lines: [['antigravity']] };
  const rows = await render(input, config, Date.now());
  assert.deepEqual(rows, ['antigravity neon gemini-4-neon high']);
  const stateFile = path.join(dir, 'neon.state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.status = 'idle';
  fs.writeFileSync(stateFile, JSON.stringify(state));
  assert.deepEqual(await render(input, config, Date.now()), ['antigravity neon gemini-4-neon high   idle']);
  assert.deepEqual(await render(input, config, Date.now() + 11 * 60000), []);
});

test('foreign-platform workers use state freshness while local dead PIDs stay hidden', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-foreign-worker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'neon.state.json');
  const state = { agent: 'antigravity', sessionId: 'native-session', status: 'running', pid: 2147483647,
    platform: process.platform === 'win32' ? 'linux' : 'win32', launch: { model: 'gemini-4-neon-high' } };
  fs.writeFileSync(file, JSON.stringify(state));
  const input = { scratchpad_dir: root };
  assert.equal(load(input, at => Date.now() - at < 60000).agents[0].name, 'neon');
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(file, old, old);
  assert.equal(load(input, at => Date.now() - at < 60000), null);
  state.platform = process.platform;
  fs.writeFileSync(file, JSON.stringify(state));
  assert.equal(load(input, () => true), null);
  delete state.platform;
  fs.writeFileSync(file, JSON.stringify(state));
  assert.equal(load(input, () => true), null);
  assert.equal(isCrossPlatform({ windowsMount: true }, 'linux'), true);
  assert.equal(isCrossPlatform({ windowsMount: false }, 'linux'), false);
  assert.equal(isCrossPlatform({ platform: 'linux', windowsMount: true }, 'linux'), false);
});
