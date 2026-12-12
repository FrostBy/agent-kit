'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const path = require('node:path');
const { connectInteractive, interactiveRequest, interactiveResult, interactiveSandboxDecision } = require('../src/agents/interactive-client');
const { connectOwner } = require('../src/agents/mesh-owner');

function fixture(t, agent, mode) {
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  const writes = [], requests = [];
  const send = msg => proc.stdout.write(JSON.stringify(msg) + '\n');
  proc.stdin.on('data', data => {
    const msg = JSON.parse(data); writes.push(msg);
    if (agent === 'kimi' && msg.id && msg.method !== 'session/prompt') queueMicrotask(() => send({ id: msg.id,
      result: msg.method === 'initialize' ? { agentCapabilities: { loadSession: true } } : { sessionId: 'saved-session' } }));
    if (agent === 'claude' && msg.type === 'control_request') queueMicrotask(() => send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }));
  });
  let args;
  const client = connectInteractive({ agent, mode, sessionId: 'saved-session', cwd: '/project', env: { CODEX_THREAD_ID: 'owner', CLAUDECODE: '1' },
    spawn(exe, argv, options) { args = argv; assert.equal(options.env.CODEX_THREAD_ID, undefined); assert.equal(options.env.CLAUDECODE, undefined); return proc; },
    onRequest: msg => requests.push(msg) });
  t.after(() => client.close());
  return { client, send, writes, requests, args: () => args };
}
test('Kimi write permissions resolve text paths against agent cwd and keep outside writes as events', () => {
  const cwd = path.resolve('kimi-workspace');
  const decide = content => interactiveSandboxDecision('kimi', interactiveRequest('kimi', {
    method: 'session/request_permission', params: { toolCall: { title: 'Write', content } }
  }), { sandbox: 'workspace-write', cwd });
  for (const text of [
    'Requesting approval to Writing inside.txt',
    'Editing inside.txt\nnext line',
    'Creating inside.txt...',
    'Writing inside.txt…',
    'Writing "inside.txt"'
  ]) assert.equal(decide([{ type: 'content', content: { type: 'text', text } }]), 'approve', text);
  for (const text of ['Writing ../x.txt', `Writing ${path.resolve(cwd, '../outside.txt')}`, 'Requesting approval']) {
    assert.equal(decide([{ type: 'content', content: { type: 'text', text } }]), null, text);
  }
  assert.equal(decide([{ type: 'diff', path: path.join(cwd, 'inside.txt') }]), 'approve');
  assert.equal(decide([{ locations: [{ path: path.join(cwd, 'inside.txt') }] }]), 'approve');
  assert.equal(decide([{ path: path.resolve(cwd, '../outside.txt'), content: { text: 'Writing inside.txt' } }]), null);
});
test('ACP keeps requests open, completes from prompt result, cancels and loads the saved session', async t => {
  const f = fixture(t, 'kimi'); await f.client.ready;
  assert(f.writes.some(m => m.method === 'session/load' && m.params.sessionId === 'saved-session'));
  const done = f.client.prompt('first'); await new Promise(r => setImmediate(r));
  f.send({ id: 'permission', method: 'session/request_permission', params: { sessionId: 'saved-session' } });
  assert.equal(f.requests.length, 1); assert(!f.writes.some(m => m.id === 'permission'));
  f.client.respond('permission', { outcome: { outcome: 'cancelled' } });
  f.send({ method: 'session/update', params: { sessionId: 'saved-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
  const prompt = f.writes.find(m => m.method === 'session/prompt');
  await f.client.interrupt(); assert.equal(f.writes.at(-1).method, 'session/cancel');
  f.send({ id: prompt.id, result: { stopReason: 'cancelled' } });
  assert.deepEqual(await done, { text: 'done', status: 'interrupted' });
});

test('Antigravity native write permissions honor sandbox boundaries and network policy', () => {
  const cwd = path.resolve('antigravity-workspace');
  const decide = (toolCall, sandbox = 'workspace-write', network = false) => interactiveSandboxDecision('antigravity',
    interactiveRequest('antigravity', { method: 'session/request_permission', params: { toolCall } }), { cwd, sandbox, network });
  assert.equal(decide({ title: 'write_file', locations: [{ path: path.join(cwd, 'inside.txt') }] }), 'approve');
  assert.equal(decide({ title: 'write_file', locations: [{ path: 'inside.txt' }] }), 'approve');
  assert.equal(decide({ title: 'write_file', locations: [{ path: '../outside.txt' }] }), null);
  assert.equal(decide({ title: 'write_file', locations: [{ path: path.resolve(cwd, '../outside.txt') }] }), null);
  assert.equal(decide({ title: 'Apply changes', kind: 'edit' }, 'read-only'), 'deny');
  assert.equal(decide({ title: 'delete_file' }, 'read-only'), 'deny');
  assert.equal(decide({ title: 'read_url' }), null);
  assert.equal(decide({ title: 'read_url' }, 'workspace-write', true), 'approve');
  for (const call of [
    { kind: 'execute', title: 'Fetch test fixture', rawInput: { CommandLine: 'curl https://example.invalid' } },
    { kind: 'execute', title: 'Invoke-WebRequest https://example.invalid' },
    { name: 'run_command', args: { CommandLine: 'git fetch' } },
  ]) {
    assert.equal(decide(call), null);
    assert.equal(decide(call, 'workspace-write', true), 'approve');
  }
  assert.equal(decide({ kind: 'execute', rawInput: { CommandLine: 'git status --short' } }), 'approve');
});

test('Antigravity auto-approval requires a trusted structured MCP call and a one-time option', () => {
  const rawInput = { ServerName: 'indexer', ToolName: 'search', Arguments: '{}' };
  const toolCall = { kind: 'execute', name: 'call_mcp_tool', title: 'MCP Tool search', rawInput, args: rawInput };
  const once = [{ kind: 'allow_once', optionId: 'allow' }];
  const decide = (tool = toolCall, { allow = ['indexer/search'], options = once, sandbox, mode, allowAllMcpTools } = {}) => interactiveSandboxDecision('antigravity',
    interactiveRequest('antigravity', { method: 'session/request_permission', params: { toolCall: tool, options } }),
    { cwd: path.resolve('project'), sandbox, mode, readOnlyMcpTools: allow, allowAllMcpTools });
  assert.equal(decide(), 'approve');
  assert.equal(decide(toolCall, { sandbox: 'read-only' }), 'approve');
  assert.equal(decide(toolCall, { allow: ['indexer/*'], sandbox: 'read-only' }), 'approve');
  assert.equal(decide({ ...toolCall, rawInput: { ...rawInput, ServerName: 'other' }, args: { ...rawInput, ServerName: 'other' } }, { allow: ['indexer/*'], sandbox: 'read-only' }), null);
  assert.equal(decide(toolCall, { allow: [], sandbox: 'workspace-write' }), null);
  assert.equal(decide({ ...toolCall, rawInput: { ...rawInput, ServerName: 'other' } }), null);
  assert.equal(decide({ ...toolCall, args: { ...rawInput, ToolName: 'edit' } }), null);
  assert.equal(decide({ ...toolCall, rawInput: undefined }), null);
  assert.equal(decide({ ...toolCall, name: 'mcp_indexer_search' }, { sandbox: 'workspace-write' }), null);
  assert.equal(decide({ ...toolCall, name: 'run_command' }, { sandbox: 'read-only' }), null);
  assert.equal(decide({ ...toolCall, kind: 'edit' }, { sandbox: 'read-only' }), 'deny');
  assert.equal(decide(toolCall, { options: [{ kind: 'allow_always', optionId: 'always' }] }), null);
  const broad = { allow: [], allowAllMcpTools: true };
  assert.equal(decide(toolCall, broad), 'approve');
  assert.equal(decide({ ...toolCall, name: 'mcp_indexer_search' }, broad), 'approve');
  assert.equal(decide(toolCall, { ...broad, sandbox: 'read-only' }), null);
  assert.equal(decide(toolCall, { ...broad, mode: 'plan' }), null);
  assert.equal(decide({ ...toolCall, name: 'run_command' }, broad), null);
  assert.equal(decide({ ...toolCall, args: { ...rawInput, ToolName: 'edit' } }, broad), null);
});

test('Antigravity can approve a configured complete read-only shell command', () => {
  const decide = (command, args = command) => interactiveSandboxDecision('antigravity', { type: 'approval', params: {
    toolCall: { kind: 'execute', name: 'run_command', rawInput: { CommandLine: command }, args: { CommandLine: args } },
    options: [{ kind: 'allow_once', optionId: 'allow' }],
  } }, { cwd: path.resolve('project'), sandbox: 'read-only',
    shellCommands: { allow: ['git(?: -C (?:"[^"]+"|[^ ]+))? status(?: --short)?'], deny: ['git status --short'] } });
  assert.equal(decide('git status'), 'approve');
  assert.equal(decide('git -C "C:/sample repo" status --short'), 'approve');
  assert.equal(decide('git -C "C:/sample repo" reset --hard'), null);
  assert.equal(decide('git status --short; git reset --hard'), null);
  assert.equal(decide('git -C "$(Get-Location)" status'), null);
  assert.equal(decide('git status', 'git reset'), null);
  assert.equal(decide('git status --short'), 'deny');
  assert.equal(decide('git status', 'git status --short'), 'deny');
});

test('Antigravity readOnlyShell supports safe built-in reads and non-network mode with deny precedence', () => {
  const decide = (command, opts = {}) => {
    const { readOnlyShell = 'safe', deny = [], args = command } = opts;
    const sandbox = 'sandbox' in opts ? opts.sandbox : 'read-only';
    return interactiveSandboxDecision('antigravity', {
      type: 'approval',
      params: {
        toolCall: { kind: 'execute', name: 'run_command', rawInput: { CommandLine: command }, args: { CommandLine: args } },
        options: [{ kind: 'allow_once', optionId: 'allow' }],
      },
    }, { cwd: path.resolve('project'), sandbox, readOnlyShell, shellCommands: { deny } });
  };

  for (const cmd of [
    'ls antispam',
    'rg -n "pattern" src/antispam',
    'rg --files src',
    'Get-ChildItem src/antispam -Recurse',
    'Select-String -Path src/*.js -Pattern foo',
    'Get-Content README.md -TotalCount 20',
    'git status --short',
    'git -C "Z:/project/sub repo" diff --stat',
    'git --no-pager log -n 10 --oneline',
    'git branch --show-current',
    'git branch -a',
    'git branch --list "feat/*"',
    'git tag -l "v0.*"',
    'git stash list',
    'git remote -v',
    'git grep -n "loginUser\\|warmUpVisitorId" apps/ libs/',
    'Get-ChildItem apps -Directory | Select-Object Name; git grep -n "foo\\|bar" apps/ | Select-String -NotMatch "baz"',
    'Get-ChildItem -Directory | Select-Object Name; git log -n 5 --oneline; git status --short',
    'git show review:src/first.ts; echo "===NEXT==="; git show review:src/second.ts',
    'Test-Path package.json; Get-ChildItem libs/core; git show --stat abc123',
    'rg foo src | head -n 20 | sort | uniq -c',
  ]) {
    assert.equal(decide(cmd), 'approve', `safe should approve in read-only: ${cmd}`);
    assert.equal(decide(cmd, { sandbox: undefined }), 'approve', `safe should approve without --sandbox: ${cmd}`);
    assert.equal(decide(cmd, { readOnlyShell: 'off' }), null, `off should not auto-approve: ${cmd}`);
  }

  for (const cmd of [
    'rm -rf src',
    'git reset --hard',
    'git checkout main',
    'git branch new-branch',
    'git branch -D old-branch',
    'git tag v1.0.0',
    'git diff --output=leak.txt',
    'git -c core.fsmonitor=evil status',
    'git remote show origin',
    'rg --pre=evil pattern src',
    'ls antispam; rm -rf src',
    'rg foo src | sort -o out.txt',
    'rg foo src | uniq out.txt',
    'Get-ChildItem dist/*.d.ts | ForEach-Object { $_.FullName }',
    'git status || git reset --hard',
    'git grep "$(whoami)" src',
    'git show review:src/first.ts; echo "===NEXT===" > report.txt',
    'git show review:src/first.ts; echo "%PATH%"',
    'cat a > b',
    './ls antispam',
    'curl https://example.invalid',
  ]) {
    assert.equal(decide(cmd), null, `safe must not approve: ${cmd}`);
    assert.equal(decide(cmd, { sandbox: undefined }), null, `safe without sandbox must not approve: ${cmd}`);
  }

  assert.equal(decide('rg foo src | ForEach-Object { $_.FullName }', { readOnlyShell: 'non-network' }), 'approve');
  assert.equal(decide('node --test test/sync.test.js', { readOnlyShell: 'non-network' }), 'approve');
  assert.equal(decide('node --test test/sync.test.js', { readOnlyShell: 'non-network', sandbox: undefined }), null);
  assert.equal(decide('ls antispam', { readOnlyShell: 'non-network', sandbox: undefined }), 'approve');
  assert.equal(decide('curl https://example.invalid', { readOnlyShell: 'non-network' }), null);
  assert.equal(decide('git fetch origin', { readOnlyShell: 'non-network' }), null);
  assert.equal(decide('nsenter --help', { readOnlyShell: 'non-network', deny: ['nsenter(?: .*)?'] }), 'deny');
  assert.equal(decide('ls antispam', { readOnlyShell: 'safe', deny: ['ls .*'] }), 'deny');
  assert.equal(decide('ls antispam', { readOnlyShell: 'safe', args: 'rm -rf .' }), null);

  for (const cmd of [
    'Get-ChildItem dist/*.d.ts | ForEach-Object { $_.FullName }',
    'Get-ChildItem -Recurse 2>$null | Select-Object Name',
    'git show pr-163:a.ts; echo "===SEP==="; git show pr-163:b.ts',
    'git fetch origin && git diff origin/main...HEAD',
    'git grep -n "foo => bar" src/',
    'gh pr view 163 --json files',
    'gh run list --limit 5',
    'curl -s https://example.invalid/docs',
  ]) {
    assert.equal(decide(cmd, { readOnlyShell: 'denylist' }), 'approve', `denylist should approve in read-only: ${cmd}`);
    assert.equal(decide(cmd, { readOnlyShell: 'denylist', sandbox: undefined }), 'approve', `denylist should approve without sandbox: ${cmd}`);
  }
  for (const cmd of [
    'rm -rf src',
    'Get-ChildItem dist/*.d.ts | ForEach-Object { Remove-Item $_.FullName }',
    'echo "leak" > report.txt',
    'git push origin master',
    'git commit -m "bad"',
    'git reset --hard',
    'git branch -D old-branch',
    'git tag v1.0.0',
    'gh pr merge 163',
    'gh api repos/org/repo/issues -X POST -f title=hi',
    'npm install lodash',
    'curl -X POST https://example.invalid',
    'curl -o out.txt https://example.invalid',
    'sed -i "s/a/b/" file.txt',
    'bash -c "rm -rf ."',
    'sudo ls',
  ]) {
    assert.equal(decide(cmd, { readOnlyShell: 'denylist' }), null, `denylist must not approve: ${cmd}`);
    assert.equal(decide(cmd, { readOnlyShell: 'denylist', sandbox: undefined }), null, `denylist without sandbox must not approve: ${cmd}`);
  }
  assert.equal(decide('nsenter --help', { readOnlyShell: 'denylist', deny: ['nsenter(?: .*)?'] }), 'deny');
  assert.equal(interactiveSandboxDecision('antigravity', {
    type: 'approval',
    params: { toolCall: { kind: 'fetch', name: 'search_web' }, options: [{ kind: 'allow_once', optionId: 'allow' }] },
  }, { cwd: path.resolve('project'), sandbox: 'read-only', readOnlyShell: 'denylist' }), 'approve');
  assert.equal(interactiveSandboxDecision('antigravity', {
    type: 'approval',
    params: { toolCall: { kind: 'edit', name: 'write_file' }, options: [{ kind: 'allow_once', optionId: 'allow' }] },
  }, { cwd: path.resolve('project'), sandbox: 'read-only', readOnlyShell: 'denylist' }), 'deny');
});

test('Antigravity WSL uses the same Linux directory for launch, new and resume', async () => {
  for (const sessionId of [undefined, 'saved']) {
    const cwd = '/mnt/z/work tree';
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    const calls = [];
    proc.stdin.on('data', data => {
      const msg = JSON.parse(data);
      calls.push(msg);
      const result = msg.method === 'initialize' ? { agentCapabilities: { loadSession: true } } : { sessionId: 'saved' };
      proc.stdout.write(JSON.stringify({ id: msg.id, result }) + '\n');
    });
    const client = connectInteractive({ agent: 'antigravity', cwd, sessionId, wslDistro: 'Ubuntu', sandbox: 'read-only',
      env: { AGENT_BROKER_ANTIGRAVITY: '/opt/bin/agy' }, onRequest() {}, onSession() {},
      spawn(exe, args) {
        assert.equal(exe, 'wsl.exe');
        assert.deepEqual(args, ['-d', 'Ubuntu', '--cd', cwd, '--exec', '/usr/bin/env', 'SESSION_SYNC_BROKER=1', '/opt/bin/agy', 'acp', '--sandbox']);
        return proc;
      } });
    await client.ready;
    assert.equal(calls[1].method, sessionId ? 'session/load' : 'session/new');
    assert.equal(calls[1].params.cwd, cwd);
    await client.close();
  }
});

test('Antigravity connectInteractive passes --sandbox when sandboxed without network', t => {
  const spawnArgs = (sandbox, network) => {
    let captured;
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    const client = connectInteractive({ agent: 'antigravity', cwd: '/project', sandbox, network, spawn(_exe, args) { captured = args; return proc; }, onRequest() {} });
    client.ready.catch(() => {});
    t.after(() => client.close());
    return captured;
  };
  assert.deepEqual(spawnArgs('read-only', false), ['acp', '--sandbox']);
  assert.deepEqual(spawnArgs('workspace-write', false), ['acp', '--sandbox']);
  assert.deepEqual(spawnArgs('workspace-write', true), ['acp']);
  assert.deepEqual(spawnArgs('danger-full-access', false), ['acp']);
  assert.deepEqual(spawnArgs(undefined, false), ['acp']);
});
test('Claude keeps stdin open after result and routes can_use_tool, answers, denial and interrupt', async t => {
  const f = fixture(t, 'claude'); await f.client.ready;
  assert(f.args().includes('--resume')); assert(!f.args().includes('--dangerously-skip-permissions'));
  assert(!f.args().includes('--permission-mode'));
  for (const action of ['answer', 'deny', 'approve']) {
    const done = f.client.prompt(action); await new Promise(r => setImmediate(r));
    const request = { tool_name: action === 'answer' ? 'AskUserQuestion' : 'Bash', input: action === 'answer' ? { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] } : { command: 'echo hi' } };
    f.send({ type: 'control_request', request_id: action, request: { subtype: 'can_use_tool', ...request } });
    const entry = interactiveRequest('claude', f.requests.at(-1));
    const result = interactiveResult('claude', entry, { text: 'A' }, action);
    f.client.respond(action, result);
    assert.equal(result.behavior, action === 'deny' ? 'deny' : 'allow');
    if (action === 'answer') assert.equal(result.updatedInput.answers['Which?'], 'A');
    f.send({ type: 'result', session_id: 'saved-session', result: action });
    assert.equal((await done).text, action);
  }
  await f.client.interrupt(); assert.equal(f.writes.at(-1).request.subtype, 'interrupt');
});
test('ACP elicitation validates answers and permission grants only allow_once', () => {
  const entry = interactiveRequest('kimi', { method: 'elicitation/create', params: { message: 'Choose', requestedSchema: { type: 'object', properties: { q: { type: 'string', enum: ['A', 'B'] } } } } });
  assert.equal(entry.type, 'question');
  assert.throws(() => interactiveResult('kimi', entry, { text: 'C' }, 'answer'), /Unknown option/);
  assert.deepEqual(interactiveResult('kimi', entry, { text: 'B' }, 'answer'), { action: 'accept', content: { q: 'B' } });
  const permission = interactiveRequest('kimi', { method: 'session/request_permission', params: { options: [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' }, { kind: 'reject_once', optionId: 'no' }] } });
  assert.equal(interactiveResult('kimi', permission, {}, 'approve').outcome.optionId, 'once');
  assert.equal(interactiveResult('kimi', permission, {}, 'deny').outcome.optionId, 'no');
});
test('owner observer routes busy/idle on the same thread and stays passive to server requests', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-owner-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = []; let busy = true;
  const owner = connectOwner({ owner: { agent: 'codex', id: 'owner' }, onError: assert.fail, connect(options) {
    options.onRequest({ id: 'orchestrator-permission', method: 'item/tool/requestUserInput' });
    return { ready: Promise.resolve(), notify() {}, close() {}, async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/loaded/list') return { data: ['owner'] };
      if (method === 'thread/resume') return { thread: { turns: busy ? [{ id: 'active', status: 'inProgress' }] : [] } };
      return {};
    } };
  } });
  await owner.ready;
  await owner.deliver({ id: 'one', from: 'worker', type: 'approval', requestId: 'shell-request',
    payload: { toolCall: { rawInput: { CommandLine: 'full command recorded in log' } } }, summary: `git diff ${'long argument '.repeat(30)}` }, dir);
  busy = false;
  await owner.deliver({ id: 'two', from: 'worker', type: 'turn.completed', payload: { turnNumber: 3 }, summary: 'done' }, dir);
  const approval = calls.find(c => c.method === 'turn/steer').params;
  assert.equal(approval.expectedTurnId, 'active');
  const [preview, details] = approval.input[0].text.split('\n');
  assert.match(preview, /^\[mesh\] worker approval: git diff .*…$/);
  assert.ok(preview.length < 125);
  assert.match(details, /shell-request .*worker\.events\.jsonl/);
  assert.doesNotMatch(approval.input[0].text, /rawInput|full command recorded/);
  const completion = calls.find(c => c.method === 'turn/start').params;
  assert.equal(completion.threadId, 'owner');
  assert.match(completion.input[0].text, /worker\.history\.md \(turn 3\)$/);
  assert(calls.filter(c => c.method === 'thread/resume').every(c => Object.keys(c.params).length === 1));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.mesh-events.cursor.json'))).delivered, ['one', 'two']);
  owner.close();
});
test('embedded Codex and terminal Kimi report explicit unsupported-owner errors', async () => {
  for (const agent of ['codex', 'kimi']) {
    const errors = [];
    const owner = connectOwner({ owner: { agent, id: 'missing' }, onError: e => errors.push(e.message), connect: () => ({ ready: Promise.resolve(), notify() {}, close() {}, request: async method => method === 'thread/loaded/list' ? { data: [] } : {} }) });
    await assert.rejects(owner.ready, agent === 'codex' ? /shared daemon/ : /terminal wake is unsupported/);
    assert.equal(errors.length, 1); owner.close();
  }
});

test('Codex owner reports home and transport failures without claiming the thread is missing', async () => {
  for (const reason of [null, 'Could not find home directory', 'proxy exit 1']) {
    const errors = [], calls = [];
    let disconnect;
    const owner = connectOwner({ owner: { agent: 'codex', id: 'owner' }, env: reason ? { HOME: '/fixture' } : {},
      onError: error => errors.push(error), connect(options) {
        disconnect = options.onDisconnect;
        return { ready: Promise.resolve(), notify() {}, close() {}, async request(method) {
          calls.push(method);
          return method === 'thread/loaded/list' ? { data: ['owner'] } : {};
        } };
      } });
    if (reason) { await owner.ready; disconnect(reason); }
    else { await assert.rejects(owner.ready, { code: 'CODEX_SANDBOX' }); assert.equal(calls.length, 0); }
    assert.equal(errors.length, 1);
    assert.doesNotMatch(errors[0].message, /not loaded|embedded TUI/);
    if (reason !== 'proxy exit 1') assert.match(errors[0].message, /песочнице Codex.*require_escalated.*Start-Process/);
    else assert.match(errors[0].message, /proxy exit 1/);
    owner.close();
  }
});

test('Kimi owner must be live in this web server; cold sessions are never adopted by POST', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-web-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const live of [false, true]) {
    const calls = [], errors = [];
    const owner = connectOwner({ owner: { agent: 'kimi', id: 'owner', url: 'http://localhost:1234' }, env: { AGENT_MESH_KIMI_TOKEN: 'fake-test-token' }, onError: error => errors.push(error.message),
      async fetch(url, options) {
        calls.push({ url, options });
        assert.equal(options.redirect, 'error'); assert.equal(options.headers.Authorization, 'Bearer fake-test-token');
        return { ok: true, json: async () => ({ code: 0, data: url.includes('/api/v2/') ? { items: [{ id: 'owner', activity: { model: live ? 'fake' : null } }] } : { id: 'owner', workspace_id: 'workspace' } }) };
      }
    });
    if (!live) { await assert.rejects(owner.ready, /Terminal\/cold/); assert.equal(errors.length, 1); }
    else {
      await owner.ready;
      await owner.deliver({ id: 'event', from: 'worker', type: 'turn.completed', payload: {} }, dir);
      assert.equal(calls.filter(c => c.options.method === 'POST').length, 1);
      assert(calls.at(-1).url.endsWith('/sessions/owner/prompts'));
    }
    if (!live) assert(!calls.some(c => c.options.method === 'POST'));
    owner.close();
  }
});


for (const agent of ['opencode', 'antigravity']) test(`${agent} ACP starts or resumes, sets model and handles conversation, permissions and cancellation`, async () => {
  for (const sessionId of [undefined, 'saved-session']) {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill() { this.killed = true; } });
    const writes = [], requests = [], sessions = [], updates = [];
    const send = msg => proc.stdout.write(JSON.stringify(msg) + '\n');
    proc.stdin.on('data', data => {
      const msg = JSON.parse(data); writes.push(msg);
      if (msg.id && msg.method !== 'session/prompt') queueMicrotask(() => send({ id: msg.id,
        result: msg.method === 'initialize' ? { agentCapabilities: { loadSession: true } } : { sessionId: 'saved-session' } }));
    });
    const client = connectInteractive({ agent, cwd: '/project', sessionId, model: 'provider/model',
      env: { [`AGENT_BROKER_${agent.toUpperCase()}`]: 'custom-acp' },
      spawn(exe, args, options) { assert.equal(exe, 'custom-acp'); assert.deepEqual(args, ['acp']); assert.equal(options.env.SESSION_SYNC_BROKER, '1'); return proc; },
      onSession: id => sessions.push(id), onRequest: msg => requests.push(msg), onUpdate: msg => updates.push(msg) });
    await client.ready;
    assert.deepEqual(writes.map(m => m.method), ['initialize', sessionId ? 'session/load' : 'session/new', agent === 'antigravity' ? 'session/set_model' : 'session/set_config_option']);
    assert.deepEqual(writes[2].params, agent === 'antigravity'
      ? { sessionId: 'saved-session', modelId: 'provider/model' }
      : { sessionId: 'saved-session', configId: 'model', value: 'provider/model' });
    assert.deepEqual(sessions, ['saved-session']);
    assert(!writes.some(m => m.method === 'session/prompt'));
    const done = client.prompt('hello'); await new Promise(r => setImmediate(r));
    await assert.rejects(client.prompt('second'), /steer=false/);
    send({ id: 'permission', method: 'session/request_permission', params: { options: [{ kind: 'reject_once', optionId: 'no' }] } });
    const entry = interactiveRequest('opencode', requests[0]);
    client.respond('permission', interactiveResult('opencode', entry, {}, 'deny'));
    assert.equal(writes.at(-1).result.outcome.optionId, 'no');
    send({ method: 'session/update', params: { sessionId: 'saved-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } } });
    assert.equal(updates.length, 1);
    const prompt = writes.find(m => m.method === 'session/prompt');
    await client.interrupt(); assert.equal(writes.at(-1).method, 'session/cancel');
    send({ id: prompt.id, result: { stopReason: 'cancelled' } });
    assert.deepEqual(await done, { text: 'answer', status: 'interrupted' });
    await client.close();
    assert(proc.killed); assert(!writes.some(m => m.method === 'session/close'));
  }
});

for (const agent of ['opencode', 'antigravity']) test(`${agent} ACP reports unsupported session loading and disconnects pending prompts`, async () => {
  for (const canLoad of [false, true]) {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    const disconnects = [];
    proc.stdin.on('data', data => {
      const msg = JSON.parse(data);
      if (msg.id && msg.method !== 'session/prompt') queueMicrotask(() => proc.stdout.write(JSON.stringify({ id: msg.id,
        result: msg.method === 'initialize' ? { agentCapabilities: { loadSession: canLoad } } : { sessionId: 'saved-session' } }) + '\n'));
    });
    const client = connectInteractive({ agent, cwd: '/project', sessionId: 'saved-session', spawn: () => proc, onDisconnect: reason => disconnects.push(reason) });
    if (!canLoad) await assert.rejects(client.ready, new RegExp(`${agent} ACP cannot load sessions`));
    else {
      await client.ready;
      const done = client.prompt('hello'); await new Promise(r => setImmediate(r));
      proc.emit('exit', 1);
      await assert.rejects(done, new RegExp(`${agent} exited`));
      assert.deepEqual(disconnects, [`${agent} exited (1)`]);
    }
    await client.close();
  }
});


test('Claude receives an explicitly requested native plan mode', async t => {
  const f = fixture(t, 'claude', 'plan'); await f.client.ready;
  const at = f.args().indexOf('--permission-mode');
  assert(at >= 0);
  assert.equal(f.args()[at + 1], 'plan');
});

test('Antigravity applies native plan mode before prompting and rejects an unconfirmed mode', async () => {
  for (const confirmed of [true, false]) {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    const writes = [];
    proc.stdin.on('data', data => {
      const request = JSON.parse(data); writes.push(request);
      const result = request.method === 'initialize' ? { agentCapabilities: { loadSession: true } }
        : request.method === 'session/set_config_option' ? { configOptions: [{ id: 'mode', currentValue: confirmed ? 'plan' : 'default' }] }
        : request.method === 'session/prompt' ? { stopReason: 'end_turn' } : { sessionId: 'saved-session' };
      queueMicrotask(() => proc.stdout.write(JSON.stringify({ id: request.id, result }) + '\n'));
    });
    const client = connectInteractive({ agent: 'antigravity', cwd: '/project', sessionId: 'saved-session', mode: 'plan', spawn: () => proc });
    try {
      if (confirmed) await client.prompt('Review');
      else await assert.rejects(client.prompt('Review'), /did not confirm mode plan/);
      assert.deepEqual(writes.map(r => r.method), ['initialize', 'session/load', 'session/set_config_option', ...(confirmed ? ['session/prompt'] : [])]);
      assert.deepEqual(writes[2].params, { sessionId: 'saved-session', configId: 'mode', value: 'plan' });
    } finally { await client.close(); }
  }
});

test('Antigravity applies thought_level and auto mode via set_config_option', async () => {
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  const writes = [];
  proc.stdin.on('data', data => {
    const request = JSON.parse(data); writes.push(request);
    const result = request.method === 'initialize' ? { agentCapabilities: { loadSession: true } }
      : request.method === 'session/set_config_option'
        ? { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] }
      : request.method === 'session/prompt' ? { stopReason: 'end_turn' } : { sessionId: 'new-session' };
    queueMicrotask(() => proc.stdout.write(JSON.stringify({ id: request.id, result }) + '\n'));
  });
  const client = connectInteractive({ agent: 'antigravity', cwd: '/project', effort: 'high', mode: 'auto', spawn: () => proc });
  try {
    await client.prompt('Check');
    assert.deepEqual(writes.map(r => r.method), ['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/prompt']);
    assert.deepEqual(writes[2].params, { sessionId: 'new-session', configId: 'thought_level', value: 'high' });
    assert.deepEqual(writes[3].params, { sessionId: 'new-session', configId: 'mode', value: 'auto' });
  } finally { await client.close(); }
});

for (const agent of ['opencode', 'antigravity']) test(`${agent} closes its session only when initialize advertises close`, async () => {
  for (const close of [false, true]) {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    const methods = [];
    proc.stdin.on('data', data => {
      const msg = JSON.parse(data); methods.push(msg.method);
      queueMicrotask(() => proc.stdout.write(JSON.stringify({ id: msg.id, result: msg.method === 'initialize'
        ? { agentCapabilities: { sessionCapabilities: close ? { close: {} } : {} } } : { sessionId: 'saved-session' } }) + '\n'));
    });
    const client = connectInteractive({ agent, cwd: '/project', spawn: () => proc });
    await client.ready; await client.close();
    assert.equal(methods.includes('session/close'), close);
  }
});
