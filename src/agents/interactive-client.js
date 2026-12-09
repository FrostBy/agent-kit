'use strict';
const { spawn: defaultSpawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { questionResult } = require('./mesh');

function antigravityExecutable(env) {
  const installed = process.platform === 'win32' && env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
  return env.AGENT_BROKER_ANTIGRAVITY || (installed && fs.existsSync(installed) ? installed : 'agy');
}

// Both CLIs keep stdin open between turns. Only protocol ACKs have a deadline.
function connectInteractive({ agent, env = process.env, cwd, sessionId, model, mode, sandbox, network, spawn = defaultSpawn,
  onRequest, onUpdate = () => {}, onSession = () => {}, onDisconnect = () => {}, log = () => {}, timeout = 30000 }) {
  const kimi = agent === 'kimi', antigravity = agent === 'antigravity', acp = kimi || agent === 'opencode' || antigravity;
  const antigravitySandbox = antigravity && ['read-only', 'workspace-write'].includes(sandbox) && !network;
  const args = acp ? [...(kimi && model ? ['-m', model] : []), 'acp', ...(antigravitySandbox ? ['--sandbox'] : [])]
    : ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--permission-prompt-tool', 'stdio', ...(mode ? ['--permission-mode', mode] : []),
      ...(sessionId ? ['--resume', sessionId] : []), ...(model ? ['--model', model] : [])];
  const childEnv = { ...env, SESSION_SYNC_BROKER: '1' };
  delete childEnv.CODEX_THREAD_ID;
  delete childEnv.CLAUDECODE;
  const executable = antigravity ? antigravityExecutable(env) : env[`AGENT_BROKER_${agent.toUpperCase()}`] || agent;
  const proc = spawn(executable, args,
    { env: childEnv, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let live = true, closed = false, canClose = false, turn, text = '', currentSession = sessionId;
  const write = msg => { if (!live) throw Error('Disconnected agent'); proc.stdin.write(JSON.stringify(msg) + '\n'); };
  function lost(reason) {
    if (!live) return;
    live = false;
    for (const p of pending.values()) p.reject(Error(reason));
    pending.clear();
    turn?.reject(Error(reason)); turn = null;
    proc.kill();
    proc.stdin.destroy(); proc.stdout.destroy(); proc.stderr.destroy();
    if (!closed) onDisconnect(reason);
  }
  function request(method, params, limit = timeout) {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = limit ? setTimeout(() => { pending.delete(id); reject(Error(`Agent request timeout: ${method}`)); }, limit) : null;
      const settle = fn => value => { clearTimeout(timer); fn(value); };
      pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      try { write(acp ? { jsonrpc: '2.0', id, method, params } : { type: 'control_request', request_id: id, request: { subtype: method, ...params } }); }
      catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
    });
  }
  function respond(id, result, error) {
    write(acp ? { jsonrpc: '2.0', id, ...(error ? { error } : { result }) }
      : { type: 'control_response', response: { subtype: error ? 'error' : 'success', request_id: id,
        ...(error ? { error: error.message } : { response: result }) } });
  }
  const lines = createInterface({ input: proc.stdout });
  lines.on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch { lost('Invalid agent JSON'); return; }
    try {
      const id = acp ? msg.id : msg.response?.request_id;
      if ((acp ? !msg.method : msg.type === 'control_response') && pending.has(id)) {
        const p = pending.get(id); pending.delete(id);
        const error = acp ? msg.error : msg.response.subtype === 'error' && { message: msg.response.error };
        if (error) p.reject(Object.assign(Error(error.message), error));
        else p.resolve(acp ? msg.result : msg.response.response);
      } else if (acp && msg.id !== undefined && msg.method) {
        onRequest({ id: msg.id, method: msg.method, params: msg.params || {} });
      } else if (!acp && msg.type === 'control_request') {
        onRequest({ id: msg.request_id, method: msg.request?.subtype, params: msg.request || {} });
      } else if (!acp && msg.type === 'control_cancel_request') {
        onUpdate({ method: 'request.cancelled', params: { requestId: msg.request_id } });
      } else if (acp && msg.method === 'session/update') {
        if (msg.params?.sessionId !== currentSession || !turn) return;
        const update = msg.params.update;
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') text += update.content.text;
        onUpdate(msg);
      } else if (!acp) {
        if (msg.session_id && msg.session_id !== currentSession) { currentSession = msg.session_id; onSession(currentSession); }
        if (msg.type === 'assistant' && !msg.parent_tool_use_id) text += (msg.message?.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
        if (msg.type === 'result' && turn) {
          const active = turn; turn = null;
          active.resolve({ text: msg.result ?? text, status: msg.is_error ? 'failed' : 'completed' });
        }
        onUpdate(msg);
      }
    } catch (error) { lost(error.message); }
  });
  proc.stderr.on('data', data => log(`${agent} stderr ${String(data).trim().slice(0, 300)}`));
  proc.stdin.on('error', error => lost(error.message));
  proc.on('error', error => lost(error.message));
  proc.on('exit', code => lost(`${agent} exited (${code})`));
  const ready = (async () => {
    if (acp) {
      const init = await request('initialize', { protocolVersion: 1, clientInfo: { name: 'agent-kit', version: '0.5.5' }, clientCapabilities: { elicitation: { form: {} } } });
      canClose = kimi || !!init.agentCapabilities?.sessionCapabilities?.close;
      if (sessionId && !init.agentCapabilities?.loadSession) throw Error(`${agent} ACP cannot load sessions${kimi ? '; use --kimi-print only for legacy compatibility' : ''}`);
      const session = await request(sessionId ? 'session/load' : 'session/new', { ...(sessionId ? { sessionId } : {}), cwd, mcpServers: [] });
      currentSession = session.sessionId || sessionId;
      if (!currentSession) throw Error(`${agent} ACP returned no sessionId`);
      onSession(currentSession);
      if (antigravity && model) await request('session/set_model', { sessionId: currentSession, modelId: model });
      else if (!kimi && model) await request('session/set_config_option', { sessionId: currentSession, configId: 'model', value: model });
      if (antigravity && mode) {
        const result = await request('session/set_config_option', { sessionId: currentSession, configId: 'mode', value: mode });
        if (result?.configOptions?.find(option => option.id === 'mode')?.currentValue !== mode) {
          throw Error(`Antigravity ACP did not confirm mode ${mode}`);
        }
      }
    } else await request('initialize', { hooks: {}, sdkMcpServers: [] });
  })();
  return {
    ready, respond,
    prompt: async value => {
      await ready;
      if (turn) throw Error('Agent turn already running (steer=false)');
      text = '';
      if (acp) {
        // ACP completes a turn with the prompt RPC result, after all session/update chunks.
        turn = { reject() {} };
        try {
          const result = await request('session/prompt', { sessionId: currentSession, prompt: [{ type: 'text', text: value }] }, 0);
          return { text, status: result.stopReason === 'cancelled' ? 'interrupted' : 'completed' };
        } finally { turn = null; }
      }
      return new Promise((resolve, reject) => {
        turn = { resolve, reject };
        try { write({ type: 'user', session_id: currentSession || '', message: { role: 'user', content: value }, parent_tool_use_id: null }); }
        catch (error) { turn = null; reject(error); }
      });
    },
    interrupt() {
      if (acp) { write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: currentSession } }); return Promise.resolve(); }
      return request('interrupt', {});
    },
    async close() {
      closed = true;
      try { if (canClose && live && currentSession) await request('session/close', { sessionId: currentSession }, 5000); }
      finally { lost('Agent closed'); lines.close(); }
    }
  };
}

function interactiveRequest(agent, msg) {
  const p = msg.params;
  if (agent === 'claude') {
    if (msg.method !== 'can_use_tool') return null;
    const question = p.tool_name === 'AskUserQuestion';
    return { type: question ? 'question' : 'approval', params: { ...p,
      ...(question ? { questions: (p.input?.questions || []).map((q, i) => ({ ...q, id: q.question || String(i), isOther: true })) } : {}) },
      summary: question ? (p.input?.questions || []).map(q => q.question).join('; ') : `${p.tool_name}: ${JSON.stringify(p.input)}` };
  }
  if (msg.method === 'elicitation/create') {
    const properties = p.requestedSchema?.properties;
    if (!properties || p.mode === 'url') return null;
    return { type: 'question', params: { ...p, questions: Object.entries(properties).map(([id, s]) => {
      const options = s.enum?.map(label => ({ label })) || (s.oneOf || s.items?.anyOf || s.items?.oneOf)?.map(o => ({ label: o.const, description: o.title }));
      return { id, question: s.title || s.description || id, ...(options ? { options } : {}), isOther: !options };
    }) }, summary: p.message };
  }
  if (msg.method === 'session/request_permission') {
    if (p.toolCall?.title === 'AskUserQuestion') return { type: 'question', params: { ...p,
      questions: [{ id: 'question', question: (p.toolCall.content || []).map(c => c.content?.text || '').join('\n'), options: (p.options || []).filter(o => o.kind === 'allow_once').map(o => ({ label: o.name })) }] }, summary: 'AskUserQuestion' };
    return { type: 'approval', params: p, summary: p.toolCall?.title || `${agent} tool permission` };
  }
  return null;
}
function interactiveResult(agent, entry, payload, action) {
  const p = entry.params;
  if (entry.type === 'question') {
    const answers = questionResult(p, payload).answers;
    if (agent === 'claude') return { behavior: 'allow', updatedInput: { ...p.input,
      answers: Object.fromEntries(Object.entries(answers).map(([id, a]) => [id, a.answers.join(', ')])) } };
    if (p.options) {
      const option = p.options.find(o => o.name === answers.question.answers[0]);
      if (!option) throw Error('Unknown question option');
      return { outcome: { outcome: 'selected', optionId: option.optionId } };
    }
    const content = {};
    for (const [id, a] of Object.entries(answers)) {
      const schema = p.requestedSchema.properties[id], value = a.answers[0];
      if (schema.type === 'boolean') { if (!['true', 'false'].includes(value)) throw Error(`Expected true/false for ${id}`); content[id] = value === 'true'; }
      else if (['integer', 'number'].includes(schema.type)) {
        const n = Number(value); if (!Number.isFinite(n) || (schema.type === 'integer' && !Number.isInteger(n))) throw Error(`Expected ${schema.type} for ${id}`);
        content[id] = n;
      } else content[id] = schema.type === 'array' ? a.answers : value;
    }
    return { action: 'accept', content };
  }
  if (agent === 'claude') return action === 'approve' ? { behavior: 'allow', updatedInput: p.input } : { behavior: 'deny', message: 'Denied by orchestrator' };
  const option = (p.options || []).find(o => o.kind === (action === 'approve' ? 'allow_once' : 'reject_once'));
  if (!option) {
    if (action === 'deny') return { outcome: { outcome: 'cancelled' } };
    throw Error('No allow_once permission option');
  }
  return { outcome: { outcome: 'selected', optionId: option.optionId } };
}
// Решение брокера по --sandbox: 'approve'/'deny' — ответить агенту сразу, null — передать оркестратору.
// workspace-write: записи внутри cwd и обычные команды одобряем сами; записи вне cwd и сеть (без --network)
// уходят оркестратору. read-only: записи отклоняем автоматически, остальное — как раньше.
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const NETWORK_TOOLS = new Set(['WebFetch', 'WebSearch']);
const NETWORK_COMMAND = /\b(?:curl|wget|scp|ssh|ftp|nc)\b/i;
const ANTIGRAVITY_NETWORK_COMMAND = /\b(?:invoke-webrequest|invoke-restmethod|iwr|irm)\b|\bgit(?:\.exe)?\s+(?:fetch|pull|push|clone|ls-remote)\b/i;
const ANTIGRAVITY_WRITE_KINDS = new Set(['edit', 'delete', 'move']);
const SHELL_META = /[\r\n;&|<>$`%!]/;
const UNQUOTED_FORBIDDEN = /[\r\n&<>$`%!{}()]/;
const DOUBLE_QUOTED_FORBIDDEN = /[\r\n$`]/;
const GIT_GLOBAL_NO_ARG = new Set(['--no-pager', '--no-optional-locks', '--literal-pathspecs', '--noglob-pathspecs']);
const GIT_READ_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'ls-files', 'ls-tree', 'rev-parse',
  'describe', 'shortlog', 'merge-base', 'cat-file', 'show-ref', 'for-each-ref', 'name-rev', 'grep',
]);
const GIT_UNSAFE_FLAGS = new Set(['-o', '--output', '--ext-diff', '--textconv', '--exec', '--open-files-in-pager', '-c']);
const GIT_BRANCH_VALUE_FLAGS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format', '--color', '--column', '--abbrev']);
const GIT_BRANCH_READ_FLAGS = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '-l', '--list', '--show-current', '--no-abbrev', '--no-color', '--no-column', '--no-merged', '--merged', '--contains', '--no-contains', '--points-at', '--sort', '--format', '--color', '--column', '--abbrev', '-i', '--ignore-case']);
const SAFE_READ_COMMANDS = new Set([
  'ls', 'dir', 'tree', 'grep', 'egrep', 'fgrep', 'cat', 'head', 'tail', 'wc',
  'stat', 'file', 'which', 'where', 'pwd', 'realpath', 'readlink', 'diff', 'cmp', 'jq',
  'get-childitem', 'gci', 'get-content', 'gc', 'select-string', 'sls', 'get-item', 'gi',
  'get-location', 'gl', 'test-path', 'resolve-path', 'get-filehash', 'measure-object',
]);
const SAFE_PIPE_FILTERS = new Set(['select-object', 'select', 'sort-object', 'cut', 'tr']);

function parseSafeReadSegments(command) {
  const segments = [];
  let seg = [], current = '', quote = null, active = false, prevSep = null;
  const flushToken = () => { if (active) { seg.push(current); current = ''; active = false; } };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === '\r' || ch === '\n') return null;
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (DOUBLE_QUOTED_FORBIDDEN.test(ch)) return null;
      if (ch === '"') quote = null;
      else if (ch === '\\' && (command[i + 1] === '"' || command[i + 1] === '\\')) current += command[++i];
      else current += ch;
      continue;
    }
    if (UNQUOTED_FORBIDDEN.test(ch)) return null;
    if (ch === '"' || ch === "'") { quote = ch; active = true; }
    else if (ch === ';' || ch === '|') {
      flushToken();
      if (!seg.length) return null;
      segments.push({ tokens: seg, piped: prevSep === '|' });
      seg = [];
      prevSep = ch;
    } else if (ch === ' ' || ch === '\t') flushToken();
    else { current += ch; active = true; }
  }
  if (quote) return null;
  flushToken();
  if (!seg.length) return null;
  segments.push({ tokens: seg, piped: prevSep === '|' });
  return segments;
}

function isSafeGitArgs(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const flag = args[i];
    if (flag === '-C') {
      if (i + 1 >= args.length || !args[i + 1]) return false;
      i += 2;
    } else if (GIT_GLOBAL_NO_ARG.has(flag)) i++;
    else return false;
  }
  if (i >= args.length) return false;
  const sub = args[i].toLowerCase(), rest = args.slice(i + 1);
  if (rest.some(arg => GIT_UNSAFE_FLAGS.has(arg) || arg.startsWith('--output=') || arg.startsWith('--exec=') || arg.startsWith('--open-files-in-pager='))) return false;
  if (GIT_READ_SUBCOMMANDS.has(sub)) return true;
  if (sub === 'stash') return rest.length > 0 && (rest[0] === 'list' || rest[0] === 'show');
  if (sub === 'remote') return rest.length === 0 || (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose'));
  if (sub === 'tag') {
    if (rest.length === 0) return true;
    return rest.every(arg => arg === '-l' || arg === '--list' || arg === '-n' || /^-(?:n\d+|l)$/.test(arg) || arg.startsWith('--sort=') || arg.startsWith('--format=') || (!arg.startsWith('-') && rest.some(f => f === '-l' || f === '--list')));
  }
  if (sub === 'branch') {
    const listMode = rest.includes('-l') || rest.includes('--list');
    for (let j = 0; j < rest.length; j++) {
      const arg = rest[j];
      if (!arg.startsWith('-')) { if (!listMode) return false; continue; }
      const [flag] = arg.split('=');
      if (!GIT_BRANCH_READ_FLAGS.has(flag)) return false;
      if (!arg.includes('=') && GIT_BRANCH_VALUE_FLAGS.has(flag) && j + 1 < rest.length && !rest[j + 1].startsWith('-')) j++;
    }
    return true;
  }
  return false;
}

function isSafeReadSegment({ tokens, piped }) {
  if (!tokens.length || /[\\/]/.test(tokens[0])) return false;
  const bin = tokens[0].toLowerCase().replace(/\.exe$/, '');
  const rest = tokens.slice(1);
  if (bin === 'git') return isSafeGitArgs(rest);
  if (bin === 'rg') return !rest.some(arg => arg === '--pre' || arg.startsWith('--pre=') || arg === '--pre-glob' || arg.startsWith('--pre-glob='));
  if (bin === 'sort') return !rest.some(arg => arg === '-o' || arg === '--output' || arg.startsWith('--output=') || arg === '--compress-program' || arg.startsWith('--compress-program='));
  if (bin === 'uniq') return piped && rest.every(arg => arg.startsWith('-'));
  if (piped && SAFE_PIPE_FILTERS.has(bin)) return true;
  return SAFE_READ_COMMANDS.has(bin);
}

function isSafeReadOnlyCommand(command) {
  if (typeof command !== 'string') return false;
  const segments = parseSafeReadSegments(command);
  return Boolean(segments && segments.every(isSafeReadSegment));
}

const canApprove = options => {
  const option = Array.isArray(options) && options.find(option => option?.kind === 'allow_once');
  return typeof option?.optionId === 'string' && option.optionId;
};

const mcpAllowed = (list, server, tool) => list.includes(`${server}/${tool}`) || list.includes(`${server}/*`);

function antigravityMcpDecision({ toolCall, options }, sandbox, readOnlyMcpTools, allowAll) {
  if (sandbox === 'read-only' && ANTIGRAVITY_WRITE_KINDS.has(toolCall.kind)) return 'deny';
  if (toolCall.kind !== 'execute') return null;
  if (toolCall.name === 'call_mcp_tool') {
    const { ServerName: server, ToolName: tool } = toolCall.rawInput || {};
    if (typeof server !== 'string' || !server || typeof tool !== 'string' || !tool
      || (!allowAll && !mcpAllowed(readOnlyMcpTools, server, tool))) return null;
    const args = toolCall.args;
    if ((args?.ServerName !== undefined && args.ServerName !== server) || (args?.ToolName !== undefined && args.ToolName !== tool)) return null;
  } else if (!allowAll) return null;
  return canApprove(options) ? 'approve' : null;
}

function interactiveSandboxDecision(agent, entry, { sandbox, cwd, network, mode,
  readOnlyMcpTools = [], allowAllMcpTools = false, readOnlyShell = 'off', shellCommands = {} } = {}) {
  if (!entry || entry.type !== 'approval' || !cwd) return null;
  const p = entry.params || {};
  const name = p.toolCall?.name;
  if (agent === 'antigravity' && (name === 'call_mcp_tool' || (typeof name === 'string' && name.startsWith('mcp_')))) {
    return antigravityMcpDecision(p, sandbox, readOnlyMcpTools, allowAllMcpTools && sandbox !== 'read-only' && mode !== 'plan');
  }
  if (agent === 'antigravity' && name === 'run_command' && p.toolCall.kind === 'execute') {
    const command = p.toolCall.rawInput?.CommandLine, supplied = p.toolCall.args?.CommandLine;
    const matches = (patterns, value) => typeof value === 'string'
      && patterns?.some(pattern => new RegExp(`^(?:${pattern})$`).test(value));
    if (matches(shellCommands.deny, command) || matches(shellCommands.deny, supplied)) return 'deny';
    if (supplied !== undefined && supplied !== command) return null;
    if (typeof command === 'string' && canApprove(p.options)) {
      if (matches(shellCommands.allow, command) && !SHELL_META.test(command)) return 'approve';
      if (readOnlyShell !== 'off' && isSafeReadOnlyCommand(command)) return 'approve';
      if (sandbox === 'read-only' && readOnlyShell === 'non-network'
        && !NETWORK_COMMAND.test(command) && !ANTIGRAVITY_NETWORK_COMMAND.test(command)) return 'approve';
    }
  }
  if (!['read-only', 'workspace-write'].includes(sandbox)) return null;
  const inside = file => {
    const relative = path.relative(cwd, path.resolve(cwd, file));
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  let write = false, net = false, files = [];
  if (agent === 'claude') {
    const tool = p.tool_name || '';
    write = WRITE_TOOLS.has(tool);
    net = NETWORK_TOOLS.has(tool) || (tool === 'Bash' && NETWORK_COMMAND.test(p.input?.command || ''));
    if (write) files = [p.input?.file_path, p.input?.notebook_path, ...(p.input?.edits || []).map(e => e.file_path || p.input?.file_path)].filter(Boolean);
  } else {
    const title = p.toolCall?.title || '';
    const content = p.toolCall?.content || [];
    const text = content.map(c => c.content?.text ?? c.text ?? '').join(' ');
    write = /(?:^|\s)(?:edit|write|multiedit|notebookedit)(?:\s|$)/i.test(title);
    net = /webfetch|websearch/i.test(`${title} ${text}`) || NETWORK_COMMAND.test(text);
    if (agent === 'antigravity') {
      const tool = p.toolCall;
      write ||= ANTIGRAVITY_WRITE_KINDS.has(tool?.kind) || /\b(?:write_file|edit_file|delete_file|move_file)\b/i.test(title);
      net ||= tool?.kind === 'fetch' || /\b(?:read_url|search_web)\b/i.test(title);
      if (tool?.kind === 'execute' || tool?.name === 'run_command' || typeof tool?.rawInput?.CommandLine === 'string') {
        const command = [title, text, tool.rawInput?.CommandLine, tool.args?.CommandLine].filter(value => typeof value === 'string').join(' ');
        net ||= NETWORK_COMMAND.test(command) || ANTIGRAVITY_NETWORK_COMMAND.test(command);
      }
    }
    if (write) {
      files = content.flatMap(c => [c.path, ...(Array.isArray(c.locations) ? c.locations : []).map(l => l?.path ?? l)]).filter(v => typeof v === 'string');
      if (agent === 'antigravity' && Array.isArray(p.toolCall?.locations)) {
        files.push(...p.toolCall.locations.map(location => location?.path).filter(value => typeof value === 'string'));
      }
      for (const c of content) {
        for (const match of (c.content?.text ?? c.text ?? '').matchAll(/\b(?:Writing|Editing|Creating) ["'“‘`]?(.+?)(?=\.{3}|…|["'”’`\r\n]|$)/g)) {
          const name = match[1].trim();
          if (name) files.push(path.isAbsolute(name) ? name : path.resolve(cwd, name));
        }
      }
    }
  }
  if (sandbox === 'read-only') return write ? 'deny' : null;
  if (write) return files.length > 0 && files.every(inside) ? 'approve' : null;
  if (net) return network ? 'approve' : null;
  return 'approve';
}
module.exports = { connectInteractive, antigravityExecutable, interactiveRequest, interactiveResult, interactiveSandboxDecision, isSafeReadOnlyCommand };
