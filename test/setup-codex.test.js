'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { capture, merge } = require('../src/setup/codex');

test('fresh TOML keeps root settings outside newly added tables', () => {
  const settings = { model: 'example', features: { demo: true }, agents: { max_threads: 2 } };
  const result = merge('', settings);
  assert.deepEqual(capture(result), settings);
  assert.equal(merge(result, settings), result);
});

test('capture exports portable settings and replaces MCP credentials', () => {
  const skipped = [];
  const result = capture(`model = "gpt-test"
model_reasoning_effort = "high"
api_key = "private-root"
[features]
multi_agent = true
[tui]
notifications = false
[agents.worker]
description = "Implementation"
[mcp_servers.docs]
command = "npx"
args = ["-y", "docs-mcp", "--api-key=private-arg", "--token", "private-token"]
bearer_token = "private-bearer"
http_headers = { Authorization = "private-header" }
[mcp_servers.docs.env]
API_KEY = "private-env"
REFERENCED = "\${EXISTING}"
[mcp_servers.web]
url = "https://user:private-password@example.com/mcp?token=private-query"
bearer_token_env_var = "WEB_TOKEN"
[mcp_servers.shell]
command = "powershell"
args = ["-Command", "private-shell"]
`, { onSkip: name => skipped.push(name) });
  assert.equal(result.model, 'gpt-test');
  assert.deepEqual(result.features, { multi_agent: true });
  assert.deepEqual(result.mcp_servers.docs.env, { API_KEY: '${API_KEY}', REFERENCED: '${EXISTING}' });
  assert.deepEqual(skipped, ['shell']);
  assert.equal(result.mcp_servers.web.bearer_token_env_var, 'WEB_TOKEN');
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test('merge preserves unrelated configuration, credentials and comments and is idempotent', () => {
  const source = `# Configuration 🐱
model = "old" # chosen model
api_key = "keep-private"
notify = ["custom", "hook"]
[features]
# keep feature comment
multi_agent = false
existing = true
[mcp_servers.docs]
command = "old"
bearer_token = "keep-token"
[mcp_servers.docs.env]
LOCAL = "keep-env"
`;
  const settings = { model: 'new', features: { multi_agent: true, another: false }, tui: { notifications: true }, mcp_servers: { docs: { command: 'npx', args: ['docs'], env: { KEY: '${KEY}' } } } };
  const result = merge(source, settings);
  for (const fragment of ['# Configuration 🐱', '# chosen model', 'api_key = "keep-private"', 'notify = ["custom", "hook"]', '# keep feature comment', 'existing = true', 'bearer_token = "keep-token"', 'LOCAL = "keep-env"']) assert.ok(result.includes(fragment), fragment);
  assert.equal(merge(result, settings), result);
  assert.equal(capture(result).model, 'new');
});

test('merge handles dotted keys, inline tables, multiline strings and CRLF', () => {
  const source = 'model = """old\nmodel""" # model\nfeatures = { multi_agent = false, existing = true }\n[tui]\nnotifications = false\n'.replaceAll('\n', '\r\n');
  const result = merge(source, { model: 'new', features: { multi_agent: true }, tui: { notifications: true } });
  assert.ok(result.includes('# model'));
  assert.deepEqual(capture(result).features, { multi_agent: true, existing: true });
  assert.equal(merge(result, { model: 'new', features: { multi_agent: true } }), result);
  assert.equal(merge('features.multi_agent = false\n', { features: { multi_agent: true } }), 'features.multi_agent = true\n');
});

test('invalid TOML and conflicting shapes fail without returning a replacement', () => {
  assert.throws(() => capture('model = "secret-do-not-echo\n'), error => !error.message.includes('secret-do-not-echo'));
  assert.throws(() => merge('model = "one"\nmodel = "two"\n', { model: 'new' }), /Invalid/);
  assert.throws(() => merge('features = false\n', { features: { enabled: true } }), /Conflicting|Invalid/);
  assert.throws(() => merge('', { auth: { key: 'secret' } }), /Unsupported/);
  assert.throws(() => merge('', { model: null }), /TOML-compatible/);
});

test('quoted dotted keys and hash signs in strings are preserved', () => {
  const source = '[mcp_servers."a=b"]\ncommand = "old"\n[tui]\n"a=b" = "old # literal"\n';
  const settings = { mcp_servers: { 'a=b': { command: 'npx' } }, tui: { 'a=b': 'new # literal' } };
  const result = merge(source, settings);
  assert.equal(merge(result, settings), result);
  assert.equal(capture(result).tui['a=b'], 'new # literal');
  assert.ok(!result.includes('literal" #'));
});

test('safeServer unwraps ordinary Windows npx wrapper and scrubs header arguments', () => {
  const { safeServer } = require('../src/setup/codex');
  const result = safeServer('docs', { command: 'cmd.exe', args: ['/c', 'npx', '-y', 'docs', '--headers', 'Authorization=private-header'] });
  assert.equal(result.command, 'npx');
  assert.deepEqual(result.args.slice(0, 3), ['-y', 'docs', '--headers']);
  assert.doesNotMatch(JSON.stringify(result), /private-header/);
});
