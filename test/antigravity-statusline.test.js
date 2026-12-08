'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { renderAntigravity, configureStatusline } = require('../src/antigravity');
const { ANTIGRAVITY_DEFAULTS } = require('../src/config');
const { deepMerge } = require('../src/util');

const now = Date.parse('2026-12-08T12:00:00Z');
const cfg = (over = {}) => deepMerge(ANTIGRAVITY_DEFAULTS, { color: false, links: false, ...over });
const snapshot = () => ({
  product: 'antigravity', cwd: path.resolve('/umbrella/repo'),
  workspace: { project_dir: path.resolve('/umbrella'), current_dir: path.resolve('/umbrella/repo') },
  conversation_id: 'test-conversation', conversation_title: 'Test title',
  model: { id: 'test-model', display_name: 'Test Model', effort: 'high' },
  context_window: { used_percentage: 25, context_window_size: 200000, current_usage: { input_tokens: 50000 } },
  quota: { gemini: { remaining_fraction: 0.75, reset_time: '2026-12-08T13:00:00Z' } },
});

test('Antigravity combines model, effort, mode, context, quotas, Git and shortcuts', async () => {
  let scanned;
  const input = snapshot();
  input.model.display_name = 'Test Model (High)';
  input.cycle_mode = 'auto';
  const rows = await renderAntigravity(input, cfg(), now, {
    git: (cwd) => {
      scanned = cwd;
      return { mode: 'umbrella', root: cwd, repos: [{ dir: path.join(cwd, 'repo'), branch: 'main', changed: 1, add: 2, del: 1 }] };
    },
  });
  assert.equal(scanned, path.resolve('/umbrella'));
  assert.match(rows[0], /^Test Model high\s+ctx .*25% 50k\/200k$/);
  assert.match(rows[1], /gemini .*25% ↻ 1h00m/);
  assert.match(rows.join('\n'), /main.*\+2.*−1/);
  assert.match(rows.at(-3), /main.*\+2.*−1/);
  assert.deepEqual(rows.slice(-2), ['\u2800', 'Auto   ? shortcuts   Shift+Tab mode']);
});

test('Antigravity shows each execution mode without putting a shortcut hint in the header', async () => {
  const layout = cfg();
  for (const [mode, label] of [[undefined, 'Default'], ['accept-edits', 'Accept Edits'], ['auto', 'Auto'], ['plan', 'Plan']]) {
    const rows = await renderAntigravity({ ...snapshot(), cycle_mode: mode }, layout, now, { git: () => null });
    assert.deepEqual(rows.slice(-2), ['\u2800', `${label}   ? shortcuts   Shift+Tab mode`]);
  }
});

test('Antigravity header shows live activity and counts only running work', async () => {
  const input = { ...snapshot(), agent_state: 'working', task_count: 2,
    subagents: [{ status: 'running' }, { status: 'completed' }] };
  const draw = async (over) => (await renderAntigravity({ ...input, ...over }, cfg(), now, { git: () => null }))[0];
  assert.match(await draw({}), /working\s+tasks 2\s+agents 1$/);
  assert.match(await draw({ agent_state: 'tool_use', tool_confirmation_pending: true }), /awaits approval\s+tasks 2\s+agents 1$/);
  assert.match(await draw({ agent_state: 'idle' }), /tasks 2\s+agents 1$/);
  assert.match(await draw({ agent_state: 'idle', task_count: 0, subagents: [{ status: 'completed' }] }), /50k\/200k$/);
});

test('Antigravity shows Gemini quotas above partner quotas and handles other buckets', async () => {
  const input = snapshot();
  input.quota = {
    '3p-5h': { remaining_fraction: 1 }, '3p-weekly': { remaining_fraction: 1 },
    'gemini-5h': { remaining_fraction: 0.86 }, 'gemini-weekly': { remaining_fraction: 0.97 },
    'arbitrary-bucket': { remaining_fraction: 0, reset_in_seconds: 1800 },
    requests: { remaining_amount: 42, reset_in_seconds: 3600 },
    disabled: { disabled: true, remaining_fraction: 0 },
    unknown: {},
    malformed: { remaining_fraction: '0.5' },
  };
  const rows = await renderAntigravity(input, cfg({ lines: [['quota']] }), now);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /^Gemini 5h .*14%.*Gemini 7d .*3%/);
  assert.match(rows[1], /^Partner 5h .*0%.*Partner 7d .*0%/);
  assert.match(rows[0], /arbitrary-bucket .*100% ↻ 30m/);
  assert.match(rows[0], /requests 42 left ↻ 1h00m/);
  assert.doesNotMatch(rows[0], /disabled|unknown|malformed|out in/);
});

test('Antigravity custom layouts cannot load Claude account usage or Claude transcripts', async () => {
  const forbidden = () => { throw new Error('Claude source called'); };
  const rows = await renderAntigravity(snapshot(), cfg({ lines: [['session-name', 'plan', 'limit-model', 'cost-today', 'activity']] }), now, {
    usage: forbidden, plan: forbidden, today: forbidden, transcript: forbidden,
  });
  assert.deepEqual(rows, ['Test title']);
});

test('Antigravity statusline install is idempotent and restores only its setting', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-statusline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, 'settings.json');
  const original = { statusLine: { command: 'previous' }, model: 'keep-model', hooks: { keep: true } };
  fs.writeFileSync(settingsPath, JSON.stringify(original));
  configureStatusline({ dir, log: () => {} });
  configureStatusline({ dir, log: () => {} });
  const installed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const command = installed.statusLine.command;
  assert.notEqual(installed.statusLine.stack_with_default, true);
  assert.match(command, / --antigravity$/);
  if (process.platform === 'win32') assert.doesNotMatch(command, /"/);
  const footer = spawnSync(command, { shell: true, cwd: dir, input: JSON.stringify(snapshot()), encoding: 'utf8',
    env: { ...process.env, HOME: dir, USERPROFILE: dir, AGENT_STATUSLINE_CONFIG: '', NO_COLOR: '1' }, timeout: 5000 });
  assert.equal(footer.status, 0, footer.stderr);
  assert.match(footer.stdout, /Test Model high.*ctx .*25% 50k\/200k/);
  assert.equal(installed.model, original.model);
  assert.deepEqual(installed.hooks, original.hooks);
  installed.model = 'updated-model';
  fs.writeFileSync(settingsPath, JSON.stringify(installed));
  configureStatusline({ dir, remove: true, log: () => {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { ...original, model: 'updated-model' });
});

test('Antigravity refuses to overwrite malformed settings', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-statusline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, '{invalid');
  assert.throws(() => configureStatusline({ dir, log: () => {} }), /cannot parse/);
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{invalid');
});

test('Antigravity CLI uses a separate config and renders the documented stdin payload', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-statusline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'statusline.json');
  fs.writeFileSync(configPath, JSON.stringify({ color: false, lines: [['model', 'effort', 'context']] }));
  const result = spawnSync(process.execPath, ['statusline.js', '--antigravity'], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', input: JSON.stringify(snapshot()),
    env: { ...process.env, AGENT_STATUSLINE_CONFIG: configPath }, timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Test Model high.*25% 50k\/200k/);
  const scoped = spawnSync(process.execPath, ['-e', 'console.log(require("./src/util").CONFIG_PATH)', '--', '--antigravity'], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env: { ...process.env, AGENT_STATUSLINE_CONFIG: '' },
  });
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.equal(scoped.stdout.trim(), path.join(os.homedir(), '.gemini', 'antigravity-cli', 'statusline.json'));
});
