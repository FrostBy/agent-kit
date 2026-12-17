#!/usr/bin/env node
// Живая сессия Codex app-server, Kimi ACP или Claude stream-json с почтовым ящиком.
// Сообщения - файлы в <state>/<name>.inbox/ (любое имя, порядок по имени): во время хода Codex
// уходят как turn/steer, после хода - новым ходом в ту же сессию. Команды в файле: /interrupt, /exit.
// Выход: <name>.out.md - последний ответ агента, <name>.history.md - все ходы, <name>.log - события,
// <name>.state.json - {status: starting|running|idle|reconnecting|done|error, turns, lastTurnAt, threadId|sessionId, lastTurnStatus}.
// `send` и `wait` печатают <name>.out.md. `send --notify` оставляет доставку подписчику mesh.
// Десктопный Codex и обычный `codex exec` не затрагиваются: подключение - обычный клиент демона
// через `codex app-server proxy`, config.toml не меняется, настройки идут параметрами потока.
'use strict';
const { spawn } = require('node:child_process');
const { connectProxy, sandboxError, isDaemonUnavailable } = require('../../src/agents/codex-client');
const { plain } = require('../../src/agents/codex-path');
const { resolve: resolvePolicy, ANTIGRAVITY_MODES } = require('../../src/agents/model-policy');
const { syncThreads } = require('../../src/agents/sync-protection');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { eventWriter, questionResult, approvalResult, alive, renameSyncRetry } = require('../../src/agents/mesh');

process.env.SESSION_SYNC_BROKER = '1';
const argv = process.argv.slice(2);
if (['answer', 'approve', 'deny', 'interrupt', 'exit', 'events', 'ack'].includes(argv[0])) {
  require('../../src/agents/mesh').runCommand(argv).catch(error => { console.error(error.message); process.exitCode = 1; });
} else {
if (argv[0] === 'send' || argv[0] === 'wait') {
  runSendWait(argv[0], argv.slice(1)).catch(error => { console.error(error.message); process.exitCode = 1; });
} else {
const opt = { images: [], claudeConfigDirs: [] };
for (let i = 0; i < argv.length; i++) {
  const k = argv[i];
  const v = () => { const value = argv[++i]; if (!value || value.startsWith('--')) throw Error(`Missing value for ${k}`); return value; };
  if (k === '--agent') opt.agent = v();
  else if (k === '--name') opt.name = v();
  else if (k === '--state') opt.state = v();
  else if (k === '--prompt') opt.prompt = v();
  else if (k === '--resume') opt.resume = true;
  else if (k === '--kimi-print') opt.kimiPrint = true;
  else if (k === '--cwd') opt.cwd = v();
  else if (k === '--model') opt.model = v();
  else if (k === '--effort') opt.effort = v();
  else if (k === '--mode') opt.mode = v();
  else if (k === '--sandbox') opt.sandbox = v();
  else if (k === '--approval-policy') opt.approvalPolicy = v();
  else if (k === '--network') opt.network = true;
  else if (k === '--search') opt.search = true;
  else if (k === '--image') opt.images.push(v());
  else if (k === '--idle-min') opt.idleMin = Number(v());
  else if (k === '--claude-config-dir') opt.claudeConfigDirs.push(v());
  else throw new Error(`unknown arg ${k}`);
}
if (!opt.name || !opt.state || (!opt.prompt && !opt.resume)) {
  console.error('usage: agent-broker --agent codex|kimi|claude|opencode|antigravity --name X --state DIR --prompt FILE [--cwd DIR] [--model M] [--effort E] [--mode default|plan (codex, claude) | default|accept-edits|auto|plan (antigravity)] [--sandbox read-only|workspace-write] [--network] [--search] [--image PNG]... [--idle-min 15] [--kimi-print] [--claude-config-dir DIR]...');
  process.exit(2);
}
if (!/^[\w-]+$/.test(opt.name)) throw Error('Invalid agent name');
if (opt.approvalPolicy !== undefined && !['never', 'on-request', 'on-failure', 'untrusted'].includes(opt.approvalPolicy)) throw Error('Invalid --approval-policy');
const requestedCwd = opt.cwd;
opt.cwd = path.resolve(opt.cwd ?? process.cwd());
opt.idleMin ??= 15;
if (!Number.isFinite(opt.idleMin) || opt.idleMin <= 0) throw Error('Invalid --idle-min');
const base = path.join(path.resolve(opt.state), opt.name);
const inbox = `${base}.inbox`;
let previous;
{
  try { previous = JSON.parse(fs.readFileSync(`${base}.state.json`, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
if (opt.resume && previous) {
  const savedConnector = previous.launch?.connector || previous.connector || previous.agent;
  if (opt.agent && opt.agent !== savedConnector) throw Error('Cannot change connector on resume');
  if (previous.launch?.cwd) {
    if (requestedCwd && path.resolve(requestedCwd) !== path.resolve(previous.launch.cwd)) throw Error('Cannot change cwd on resume');
    opt.cwd = path.resolve(previous.launch.cwd);
  }
  if (opt.model !== undefined && opt.model !== previous.launch?.model) throw Error('Cannot change model on resume');
  opt.agent = savedConnector; opt.model = previous.launch?.model;
  opt.mode ??= previous.launch?.mode;
}
const policy = resolvePolicy({ env: process.env, cwd: opt.cwd, connector: opt.agent, model: opt.model });
opt.agent = policy.agent; opt.connector = policy.connector;
if (policy.executable) process.env[`AGENT_BROKER_${opt.agent.toUpperCase()}`] ||= policy.executable;
let workerCwd = opt.cwd;
if (policy.wslDistro) {
  if (process.platform !== 'win32') throw Error('wslDistro requires a Windows broker');
  const { execFileSync } = require('node:child_process');
  workerCwd = execFileSync('wsl.exe', ['-d', policy.wslDistro, '--cd', '~', '--exec', '/bin/sh', '-c',
    'dir=$(wslpath -a -u "$1") && test -d "$dir" && printf "%s" "$dir"', 'agent-kit', plain(opt.cwd)],
  { encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, WSL_UTF8: '1' } });
  if (!path.posix.isAbsolute(workerCwd)) throw Error('WSL could not resolve the worker directory');
}
const validModes = opt.agent === 'antigravity' ? ANTIGRAVITY_MODES : ['default', 'plan'];
if (opt.mode !== undefined && (!['codex', 'claude', 'antigravity'].includes(opt.agent) || !validModes.includes(opt.mode))) {
  throw Error(`Invalid --mode: expected ${validModes.join('|')} for --agent ${opt.agent}`);
}
if (opt.agent === 'antigravity' && opt.sandbox === 'read-only' && ['auto', 'accept-edits'].includes(opt.mode)) {
  throw Error(`Cannot combine --sandbox read-only with --mode ${opt.mode} for antigravity`);
}
if (opt.agent === 'codex') opt.mode ??= 'default';
fs.mkdirSync(inbox, { recursive: true });
if (opt.resume && (previous?.agent !== opt.agent || !(opt.agent === 'codex' ? previous?.threadId : previous?.sessionId))) throw Error('Cannot resume: no saved threadId/sessionId');
if (opt.resume && opt.agent === 'codex' && !/^[\w-]+$/.test(previous.threadId)) throw Error('Invalid saved thread ID');
if (previous?.pid && previous.pid !== process.pid && !['done', 'error'].includes(previous.status)) {
  let live = true; try { process.kill(previous.pid, 0); } catch (error) { if (error.code === 'ESRCH') live = false; }
  if (live) throw Error('Broker state is owned by a live process');
}
if (!opt.resume && previous && fs.readdirSync(inbox).some(name => !name.startsWith('.'))) {
  throw Error('Previous worker has pending inbox messages. Use --resume or choose a different --name.');
}
// Turn numbers address the append-only NAME.history.md even across fresh launches.
const state = { ...(opt.resume ? previous : {}), agent: opt.agent, status: 'starting', turns: previous?.turns || 0, pid: process.pid };
state.platform = process.platform;
state.connector = opt.connector;
state.launch = { agent: opt.agent, connector: opt.connector, cwd: opt.cwd, model: opt.model, effort: opt.effort, mode: opt.mode, sandbox: opt.sandbox,
  approvalPolicy: opt.approvalPolicy, network: !!opt.network, search: !!opt.search, idleMin: opt.idleMin, kimiPrint: !!opt.kimiPrint, claudeConfigDirs: opt.claudeConfigDirs };
if (opt.resume) state.turnId = null;
const claudeOwner = dir => {
  const parts = path.resolve(dir).split(path.sep);
  const idx = parts.findLastIndex(p => p.toLowerCase() === 'scratchpad');
  if (idx >= 3 && /^claude(?:-\d+)?$/i.test(parts[idx - 3]) && /^[\w-]+$/.test(parts[idx - 1])) {
    return { sessionId: parts[idx - 1], wsl: /^claude-\d+$/i.test(parts[idx - 3]) };
  }
  return null;
};
const detectedOwner = claudeOwner(opt.state);
if (detectedOwner) {
  state.owner = detectedOwner.sessionId;
  if (!state.ownerPid && !detectedOwner.wsl && !process.env.AGENT_KIT_WSL_BROKER) {
    void require('../../src/sync/process-cache').identity('claude').then(id => {
      if (id) { state.ownerPid = Number(id.split(':')[0]); save(); }
    });
  }
}
// Windows refuses to replace a file another process is reading (hooks and waiters poll it): retry, then write in place.
const publishStatus = opt.agent === 'antigravity' ? require('../../src/sources/antigravity').publish : null;
let lastStateWriteAt = 0;
const save = () => {
  const tmp = `${base}.state.json.${process.pid}.tmp`, file = `${base}.state.json`, text = JSON.stringify(state, null, 2);
  fs.writeFileSync(tmp, text);
  for (let attempt = 0; attempt < 20; attempt++) {
    try { fs.renameSync(tmp, file); lastStateWriteAt = Date.now(); publishStatus?.(base, state, process.env); return; }
    catch (error) { if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
  fs.rmSync(tmp, { force: true }); fs.writeFileSync(file, text);
  lastStateWriteAt = Date.now();
  publishStatus?.(base, state, process.env);
};
if (!opt.resume) {
  state.orchestrator = process.env.CODEX_THREAD_ID ? { agent: 'codex', id: process.env.CODEX_THREAD_ID }
    : process.env.KIMI_SESSION_ID ? { agent: 'kimi', id: process.env.KIMI_SESSION_ID, url: process.env.AGENT_MESH_KIMI_URL } : null;
}
if (state.orchestrator) {
  if (state.owner !== state.orchestrator.id) delete state.ownerPid;
  state.owner = state.orchestrator.id;
}
save();
const log = (s) => fs.appendFileSync(`${base}.log`, `[${new Date().toISOString()}] ${s}\n`);
const writeEvent = eventWriter(base, opt.name);
const sandboxFailure = (opt.agent === 'codex' || state.orchestrator?.agent === 'codex') && sandboxError(process.env);
const delivery = !sandboxFailure && state.orchestrator ? require('../../src/agents/mesh-owner').connectOwner({ owner: state.orchestrator, env: process.env, spawn, log,
  onError: error => {
    writeEvent('error', { source: 'owner', message: error.message }, { summary: error.message });
    if (error.code === 'CODEX_SANDBOX') { log(error.message); console.error(error.message); void done('error', 1); }
  } }) : null;
const emit = (...args) => {
  const event = writeEvent(...args);
  delivery?.deliver(event, path.dirname(base));
  return event;
};
const finishTurn = (text, { nextStatus = 'idle', nextTurnId = null } = {}) => {
  const completedTurnId = state.turnId;
  state.turns++;
  state.lastTurnAt = new Date().toISOString();
  state.status = nextStatus;
  state.turnId = nextTurnId;
  fs.writeFileSync(`${base}.out.md`, text ?? '');
  fs.appendFileSync(`${base}.history.md`, `\n\n## Ход ${state.turns}\n\n${text ?? ''}\n`);
  save();
  log(`turn ${state.turns} done`);
  const event = emit('turn.completed', { status: state.lastTurnStatus ?? 'completed', turnNumber: state.turns }, { turnId: completedTurnId, summary: text || state.lastTurnStatus || 'completed' });
  state.lastCompletionEvent = event.id;
  save();
};
let lastActivity = Date.now();
const claimInboxFile = (filePath, sentPath) => {
  renameSyncRetry(filePath, sentPath);
  try { fs.rmSync(sentPath, { force: true }); } catch {}
};
const takeInbox = () => {
  const entries = fs.readdirSync(inbox);
  for (const stale of entries) if (stale.startsWith('.sent-')) {
    try { fs.rmSync(path.join(inbox, stale), { force: true }); } catch {}
  }
  const files = entries.filter((f) => !f.startsWith('.')).sort();
  return files.map((f) => {
    const p = path.join(inbox, f);
    const text = fs.readFileSync(p, 'utf8');
    claimInboxFile(p, path.join(inbox, `.sent-${Date.now()}-${f}`));
    if (f.endsWith('.command.json')) {
      try {
        const command = JSON.parse(text);
        if (!command || typeof command !== 'object' || Array.isArray(command)) throw Error('Invalid command');
        return command;
      }
      catch { return { v: 1, type: 'invalid', payload: {} }; }
    }
    return text.trim();
  });
};
let shutdownCodex;
const done = (status, code = 0, reason = status === 'error' ? 'error' : 'exit') => {
  if (shutdownCodex) return shutdownCodex(status, code, reason);
  state.status = status;
  save();
  log(`exit ${status}`);
  emit('agent.exited', { status, code, reason, pid: process.pid }, { summary: `Agent exited: ${reason} (${code})` });
  if (delivery) void delivery.flush().finally(() => { delivery.close(); process.exit(code); });
  else process.exit(code);
};

if (sandboxFailure) {
  emit('error', { source: 'transport', message: sandboxFailure.message, retriable: false }, { summary: sandboxFailure.message });
  log(sandboxFailure.message); console.error(sandboxFailure.message); void done('error', 1);
} else if (opt.agent === 'codex') runCodex();
else if (opt.agent === 'kimi' && opt.kimiPrint) runKimi();
else if (['kimi', 'claude', 'opencode', 'antigravity'].includes(opt.agent)) runInteractive();
else throw new Error(`unknown agent ${opt.agent}`);
if (state.owner) setInterval(() => {
  if (state.ownerPid && !alive(state.ownerPid)) void done('done', 0, 'owner');
}, 1000);

function runCodex() {
  // Демон Codex перезапускается (обновление десктопа, «Server is draining»): соединение тогда
  // поднимается заново и поток продолжается по threadId; ход, убитый перезапуском, продолжается
  // одним автоматическим сообщением. running - только пока ход жив.
  const RETRY_MS = [2000, 5000, 10000, 20000, 30000, 60000, 60000, 120000];
  let conn = null;
  let threadId = state.threadId || null;
  let turnId = state.turnId || null;
  let closing = false;
  let lastText = null;
  let attempt = 0;
  const resumedTurns = new Set();
  const queue = [];
  let busy = false;
  const pending = new Map();
  state.pendingRequests = [];
  function resolveRequest(id, reason) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    entry.connection.resolvedRequests.add(entry.rpcId);
    state.pendingRequests = [...pending.keys()]; save();
    emit('request.resolved', { reason }, { requestId: id, turnId: entry.params.turnId, summary: reason });
  }
  function invalidate(reason, connection) {
    for (const [id, entry] of pending) if (!connection || entry.connection === connection) resolveRequest(id, reason);
  }
  function onRequest(c, msg) {
    const p = msg.params ?? {};
    if (closing || c !== conn || !threadId || p.threadId !== threadId) return;
    if (c.resolvedRequests.has(msg.id)) return;
    const question = msg.method === 'item/tool/requestUserInput';
    const approval = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(msg.method);
    if (!question && !approval) { c.respond(msg.id, undefined, { code: -32601, message: 'broker: not supported' }); return; }
    if (p.turnId && ((turnId && p.turnId !== turnId) || state.status === 'idle')) { c.respond(msg.id, undefined, { code: -32602, message: 'Stale turn' }); return; }
    if ([...pending.values()].some(e => e.connection === c && e.rpcId === msg.id)) return;
    const id = randomUUID();
    pending.set(id, { connection: c, rpcId: msg.id, method: msg.method, params: p, type: question ? 'question' : 'approval' });
    state.pendingRequests = [...pending.keys()]; save();
    emit(question ? 'question' : 'approval', { ...p, method: msg.method }, { requestId: id, turnId: p.turnId,
      summary: question ? (p.questions || []).map(q => q.question).join('; ') : p.reason || p.command || msg.method });
  }
  const input = (text, images = []) => [
    { type: 'text', text, text_elements: [] },
    ...images.map((p) => ({ type: 'localImage', path: path.resolve(p) })),
  ];
  const isDrain = (e) =>
    e?.reason === 'disconnected' ||
    e?.data?.reason === 'serverShuttingDown' ||
    /draining|reconnecting after/i.test(e?.message ?? '');
  const threadParams = () => {
    const config = { shell_environment_policy: { inherit: 'all', set: { SESSION_SYNC_BROKER: '1' } } };
    if (opt.network) config['sandbox_workspace_write'] = { network_access: true };
    if (opt.search) config.web_search = 'live';
    return {
      cwd: opt.cwd,
      ...(opt.approvalPolicy !== undefined ? { approvalPolicy: opt.approvalPolicy } : {}),
      // An explicit approval override routes approvals to the orchestrator.
      ...(opt.approvalPolicy && opt.approvalPolicy !== 'never' ? { approvalsReviewer: 'user' } : {}),
      ...(opt.model ? { model: opt.model } : {}),
      ...(opt.sandbox ? { sandbox: opt.sandbox } : {}),
      ...(Object.keys(config).length ? { config } : {}),
    };
  };

  let transportMode = 'proxy';
  function connect() {
    if (closing) return;
    const mode = transportMode;
    const c = connectProxy({ env: process.env, mode, spawn, log, timeout: REQUEST_MS,
      onNotification: msg => onMessage(c, msg),
      onRequest: msg => onRequest(c, msg),
      onDisconnect: why => {
        clearInterval(c.ticker); log(`connection lost: ${why}`);
        invalidate('disconnected', c);
        const error = sandboxError(process.env, why);
        if (!closing && error) {
          emit('error', { source: 'transport', message: error.message, retriable: false }, { turnId, summary: error.message });
          log(error.message); console.error(error.message); void done('error', 1); return;
        }
        if (!closing && mode === 'proxy' && state.orchestrator?.agent !== 'codex' && isDaemonUnavailable(why)) {
          transportMode = 'stdio';
          log('shared Codex app-server daemon unavailable; falling back to dedicated stdio:// app-server');
          connect();
          return;
        }
        if (!closing) emit('error', { source: 'transport', message: why, retriable: true }, { turnId, summary: why });
        if (!closing) reconnect();
      } });
    conn = c;
    c.resolvedRequests = new Set();
    c.ticker = setInterval(() => {
      pollInbox();
      if (!closing && !busy && !queue.length && state.status === 'idle' && Date.now() - lastActivity > opt.idleMin * 60_000) void done('done', 0, 'idle');
    }, 1000);
    c.ready.then(() => boot(c), () => {});
  }

  function reconnect() {
    if (attempt >= RETRY_MS.length) { log('reconnect: attempts exhausted'); void done('error', 1); return; }
    const wait = RETRY_MS[attempt++];
    state.status = 'reconnecting';
    save();
    log(`reconnect in ${wait} ms (attempt ${attempt})`);
    setTimeout(connect, wait);
  }

  // Ответ на запрос может не прийти при живом соединении (2026-10-30: turn/start висел час,
  // статус idle). Таймаут считает соединение потерянным: сообщение вернётся в очередь,
  // поток продолжится после переподключения по threadId. Это подтверждение запроса, не работа
  // модели: turn/start отвечает за доли секунды, ход идёт событиями. Поток на длинной истории
  // поднимается дольше - ему больше времени.
  const REQUEST_MS = Number(process.env.BROKER_REQUEST_MS ?? 90_000);
  const SLOW = new Set(['thread/start', 'thread/resume']);
  const request = (method, params, limit) => conn?.request(method, params,
    limit ?? (SLOW.has(method) ? REQUEST_MS * 10 / 3 : REQUEST_MS))
    ?? Promise.reject({ reason: 'disconnected', message: 'no connection' });
  const notify = (method, params) => conn?.notify(method, params);

  shutdownCodex = async (status, code = 0, reason) => {
    if (closing) return;
    closing = true; clearInterval(conn?.ticker);
    invalidate('agent exited');
    state.archived = false;
    try {
      if (turnId && reason === 'owner') await request('turn/interrupt', { threadId, turnId }, Math.min(REQUEST_MS, 5000)).catch(() => {});
      if (threadId) {
        if (syncThreads({ env: process.env, claudeConfigDirs: opt.claudeConfigDirs }).has(threadId)) {
          log(`archive skipped: protected sync thread ${threadId}`);
          return;
        }
        await request('thread/archive', { threadId }, Math.min(REQUEST_MS, 5000));
        state.archived = true;
      }
    } catch (error) { log(`archive failed: ${error.message || JSON.stringify(error)}`); }
    finally {
      state.status = status; save(); log(`exit ${status} archived ${state.archived}`);
      emit('agent.exited', { status, code, reason, pid: process.pid }, { turnId, summary: `Agent exited: ${reason} (${code})` });
      if (delivery) { await delivery.flush(); delivery.close(); }
      conn?.close(); process.exit(code);
    }
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { void done('done'); });
  process.on('beforeExit', () => { if (!closing) void done('done'); });

  function onMessage(c, msg) {
    if (closing || c !== conn) return;
    const m = msg.method;
    const p = msg.params ?? {};
    if (p.threadId && threadId && p.threadId !== threadId) return;
    lastActivity = Date.now();
    if (m === 'thread/settings/updated') {
      state.model = p.threadSettings.model;
      state.effort = p.threadSettings.effort;
      save();
    }
    if (m === 'serverRequest/resolved') {
      c.resolvedRequests.add(p.requestId);
      for (const [id, entry] of pending) if (entry.connection === c && entry.rpcId === p.requestId) resolveRequest(id, 'server resolved');
    } else if (m === 'turn/started') { turnId = p.turn?.id ?? turnId; state.status = 'running'; state.turnId = turnId; save(); log(`turn started ${turnId}`); }
    else if (m === 'item/completed') {
      const item = p.item ?? {};
      if (item.type === 'agentMessage') lastText = item.text ?? lastText;
      else if (item.type === 'commandExecution') log(`cmd ${String(item.command ?? '').slice(0, 200)}`);
      else if (item.type === 'fileChange') log(`files ${JSON.stringify((item.changes ?? []).map((ch) => ch.path)).slice(0, 300)}`);
    } else if (m === 'turn/completed') completeTurn(p.turn ?? {}, lastText);
    else if (m === 'error') {
      log(`error ${JSON.stringify(p).slice(0, 400)}`);
      emit('error', p, { turnId, summary: p.error?.message || p.message || 'Codex error' });
      if (isDrain(p.error ?? p)) c.lost('server draining');
    }
  }

  function completeTurn(turn, text) {
    invalidate('turn completed');
    const status = turn.status ?? 'completed';
    log(`turn completed ${status} ${turn.error ? JSON.stringify(turn.error).slice(0, 300) : ''}`);
    state.lastTurnStatus = status;
    finishTurn(status === 'completed' ? text : `[broker] ход завершился со статусом ${status}${turn.error ? `: ${JSON.stringify(turn.error).slice(0, 300)}` : ''}\n\n${text ?? ''}`);
    lastText = null;
    turnId = null;
    state.status = 'idle';
    state.turnId = null;
    save();
    pump();
  }

  const startTurn = async (text, images = []) => {
    resolvePolicy({ env: process.env, cwd: opt.cwd, connector: opt.connector, model: opt.model });
    const params = { threadId, input: input(text, images), ...(opt.effort ? { effort: opt.effort } : {}) };
    if (opt.mode === 'plan') params.collaborationMode = { mode: 'plan', settings: {
      model: opt.model ?? state.model, reasoning_effort: opt.effort ?? state.effort ?? null, developer_instructions: null,
    } };
    let res;
    try {
      res = await request('turn/start', params);
    } catch (error) {
      // Поток заархивировали снаружи, пока брокер был подключен: turn/start отвечает
      // "thread not found"/"is archived". Один раз возвращаем поток из архива и повторяем.
      if (!/thread not found|is archived/i.test(error?.message ?? '')) throw error;
      log(`turn/start rejected (${error.message}); unarchive and resume thread ${threadId}`);
      await request('thread/unarchive', { threadId });
      state.archived = false; save();
      await request('thread/resume', { threadId, ...threadParams() });
      attempt = 0;
      resolvePolicy({ env: process.env, cwd: opt.cwd, connector: opt.connector, model: opt.model });
      res = await request('turn/start', params);
    }
    turnId = res.turn?.id ?? turnId;
    state.status = 'running';
    state.turnId = turnId;
    save();
  };

  async function handle(text) {
    if (text === '/exit') {
      if (turnId) await request('turn/interrupt', { threadId, turnId }).catch(() => undefined);
      await done('done'); return;
    }
    if (text === '/interrupt') {
      if (turnId) { log('interrupt'); await request('turn/interrupt', { threadId, turnId }).catch(() => undefined); }
      return;
    }
    if (turnId) {
      resolvePolicy({ env: process.env, cwd: opt.cwd, connector: opt.connector, model: opt.model });
      log(`steer ${text.slice(0, 120)}`);
      await request('turn/steer', { threadId, expectedTurnId: turnId, input: input(text) }).catch((e) => {
        if (isDrain(e)) throw e;
        log('steer failed, queued as next turn');
        queue.push(text);
      });
    } else {
      log(`next turn ${text.slice(0, 120)}`);
      await startTurn(text);
    }
  }

  async function pump() {
    if (closing || busy || !threadId || !conn?.alive || state.status === 'reconnecting') return;
    busy = true;
    try {
      while (!closing && queue.length && conn?.alive) {
        const text = queue.shift();
        try { await handle(text); }
        catch (e) {
          if (isDrain(e)) { queue.unshift(text); log('message kept for after reconnect'); conn?.lost('request failed: draining'); break; }
          log(`message failed ${JSON.stringify(e).slice(0, 300)}`);
          emit('error', { source: 'message', ...e }, { turnId, summary: e.message || 'Message rejected' });
          state.lastTurnStatus = 'failed';
          finishTurn(`[broker] сообщение не принято сервером: ${e.message || JSON.stringify(e).slice(0, 300)}`, {
            nextStatus: turnId ? 'running' : 'idle',
            nextTurnId: turnId,
          });
        }
      }
    } finally {
      busy = false;
    }
  }

  async function control(command) {
    lastActivity = Date.now();
    if (command.v !== 1 || !command.payload || typeof command.payload !== 'object') throw Error('Invalid typed inbox command');
    const { type, payload } = command;
    if (type === 'interrupt' || type === 'exit') {
      invalidate(type);
      await handle(type === 'exit' ? '/exit' : '/interrupt'); return;
    }
    if (!['answer', 'approve', 'deny'].includes(type)) throw Error('Unknown inbox command');
    const entry = pending.get(payload.requestId);
    if (!entry || entry.connection !== conn || !conn?.alive) throw Error('Stale or resolved request ID');
    if ((type === 'answer') !== (entry.type === 'question')) throw Error('Wrong response type for request');
    const result = type === 'answer' ? questionResult(entry.params, payload) : approvalResult(entry.method, entry.params, type === 'approve');
    entry.connection.respond(entry.rpcId, result);
    resolveRequest(payload.requestId, type);
  }
  function pollInbox() {
    if (closing) return;
    // Never put decisions behind an awaited turn/start or turn/steer RPC.
    for (const value of takeInbox()) {
      const command = typeof value === 'object' ? value : ['/exit', '/interrupt'].includes(value) ? { v: 1, type: value.slice(1), payload: {} } : null;
      if (command) void control(command).catch(error => {
        log(`command failed: ${error.message}`);
        emit('error', { source: 'inbox', commandId: command.id, message: error.message }, { requestId: command.payload?.requestId, turnId, summary: error.message });
      });
      else queue.push(value);
    }
    void pump();
  }

  async function boot(c) {
    try {
      await request('initialize', { clientInfo: { name: 'claude-agent-broker', version: '2' },
        ...(opt.mode === 'plan' ? { capabilities: { experimentalApi: true } } : {}) });
      notify('initialized', {});
      if (!threadId) {
        const res = await request('thread/start', { ...threadParams(), threadSource: 'agent-kit-broker' });
        threadId = res.thread?.id;
        state.threadId = threadId; state.archived = false;
        state.model = res.model;
        state.effort = res.reasoningEffort;
        state.sandbox = res.sandbox;
        save();
        log(`thread ${threadId} model ${res.model} cwd ${res.cwd}`);
        attempt = 0;
        const first = fs.readFileSync(opt.prompt, 'utf8');
        await startTurn(first, opt.images).catch((e) => { if (isDrain(e)) queue.push(first); throw e; });
      } else {
        const stored = state.archived ? null : await request('thread/read', { threadId, includeTurns: false });
        if (state.archived || /[\\/]archived_sessions[\\/]/.test(plain(stored?.thread?.path) || '')) {
          await request('thread/unarchive', { threadId }); state.archived = false; save();
        }
        let res;
        try { res = await request('thread/resume', { threadId, ...threadParams() }); }
        catch (error) {
          if (!/is archived/i.test(error.message || '')) throw error;
          await request('thread/unarchive', { threadId }); state.archived = false; save();
          res = await request('thread/resume', { threadId, ...threadParams() });
        }
        state.model = res.model ?? state.model;
        state.effort = res.reasoningEffort;
        attempt = 0;
        const turns = res.thread?.turns ?? [];
        const last = turns[turns.length - 1];
        log(`thread resumed, status ${JSON.stringify(res.thread?.status)}, last turn ${last?.id} ${last?.status}`);
        if (turnId && last?.id === turnId && last.status === 'inProgress') {
          state.status = 'running';
          save();
        } else if (turnId) {
          // Ход, шедший до обрыва, закончился без нас: забираем итог или продолжаем убитый ход.
          const mine = last?.id === turnId ? last : null;
          const text = [...(mine?.items ?? [])].reverse().find((i) => i.type === 'agentMessage')?.text ?? lastText;
          if (mine?.status === 'completed') completeTurn(mine, text);
          else if (!resumedTurns.has(turnId)) {
            resumedTurns.add(turnId);
            log(`turn ${turnId} lost in restart -> continue`);
            turnId = null;
            await startTurn('Сессия оборвалась из-за перезапуска сервера Codex. Продолжай текущую задачу с того места, где остановился; итоговый отчёт - как требовала задача.');
          } else completeTurn(mine ?? { status: 'interrupted' }, text);
        } else {
          state.status = 'idle';
          save();
        }
      }
      pollInbox();
    } catch (e) {
      log(`boot failed ${JSON.stringify(e).slice(0, 400)}`);
      emit('error', { source: 'boot', ...e }, { turnId, summary: e.message || 'Codex boot failed' });
      if (!threadId && !isDrain(e)) { await done('error', 1); return; }
      c.lost('boot failed');
    }
  }

  connect();
}

function runKimi() {
  // Kimi в режиме -p не принимает сообщения посреди хода: ящик читается после хода и уходит
  // следующим сообщением в ту же сессию (kimi -S <id>).
  let session = state.sessionId || null;
  let active;
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => done('done'));
  const exit = done;
  shutdownCodex = (status, code, reason) => {
    if (closing) return;
    closing = true; active?.kill(); shutdownCodex = null; exit(status, code, reason);
  };
  setInterval(() => {
    if (closing || !active) return;
    const files = fs.readdirSync(inbox).filter(f => !f.startsWith('.')).sort();
    for (const file of files) {
      const text = fs.readFileSync(path.join(inbox, file), 'utf8').trim();
      let exit = text === '/exit';
      if (file.endsWith('.command.json')) { try { exit = JSON.parse(text).type === 'exit'; } catch {} }
      if (exit) { claimInboxFile(path.join(inbox, file), path.join(inbox, `.sent-${file}`)); done('done'); return; }
    }
  }, 1000);
  const turn = (text) => new Promise((resolve) => {
    try { resolvePolicy({ env: process.env, cwd: opt.cwd, connector: opt.connector, model: opt.model }); }
    catch (error) {
      state.lastTurnStatus = 'failed'; emit('error', { source: 'agent', message: error.message }, { summary: error.message });
      finishTurn(`[broker] ${error.message}`); state.status = 'idle'; lastActivity = Date.now(); save(); resolve(); return;
    }
    state.status = 'running';
    save();
    const args = [...(opt.model ? ['-m', opt.model] : []), ...(session ? ['-S', session] : []), '-p', text];
    const p = spawn(process.env.AGENT_BROKER_KIMI || 'kimi', args, { windowsHide: true, cwd: opt.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    active = p;
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; lastActivity = Date.now(); });
    p.stderr.on('data', (d) => { err += d; log(`kimi stderr ${String(d).trim().slice(0, 300)}`); });
    p.on('error', (error) => { log(error.message); done('error', 1); });
    p.on('exit', (code) => {
      active = null;
      if (closing) { resolve(); return; }
      // Kimi печатает «To resume this session: kimi -r session_<id>» в stderr.
      const m = `${out}\n${err}`.match(/kimi -r (session_[\w-]+)/);
      if (m) { session = m[1]; state.sessionId = session; }
      log(`kimi exit ${code}`);
      state.lastTurnStatus = code === 0 ? 'completed' : 'failed';
      finishTurn(out.replace(/\n?To resume this session:.*$/s, '').trim());
      state.status = 'idle';
      lastActivity = Date.now();
      save();
      resolve();
    });
  });
  (async () => {
    if (!opt.resume) await turn(fs.readFileSync(opt.prompt, 'utf8'));
    else { state.status = 'idle'; save(); }
    while (!closing) {
      const msgs = takeInbox();
      for (const text of msgs) {
        if (typeof text === 'object') {
          if (text.type === 'exit') { done('done'); return; }
          emit('error', { source: 'inbox', commandId: text.id, message: 'Kimi print mode does not support interactive control; use ACP' }); continue;
        }
        if (text === '/exit') { done('done'); return; }
        if (text === '/interrupt') continue;
        await turn(text);
      }
      if (Date.now() - lastActivity > opt.idleMin * 60_000) { done('done', 0, 'idle'); return; }
      await new Promise((r) => setTimeout(r, 1000));
    }
  })();
}

function runInteractive() {
  const { connectInteractive, interactiveRequest, interactiveResult, interactiveSandboxDecision } = require('../../src/agents/interactive-client');
  let client, closing = false, running = false, booted = false;
  const queue = [], pending = new Map(), resolved = new Set();
  state.capabilities = { steer: false, questions: true, approvals: true, interrupt: true, resume: true };
  state.pendingRequests = []; save();
  function resolve(id, reason) {
    const entry = pending.get(id); if (!entry) return;
    pending.delete(id); resolved.add(entry.rpcId);
    state.pendingRequests = [...pending.keys()]; save();
    emit('request.resolved', { reason }, { requestId: id, turnId: state.turnId, summary: reason });
  }
  function invalidate(reason) { for (const id of pending.keys()) resolve(id, reason); }
  async function pump() {
    if (!booted || running || closing || !queue.length) return;
    running = true; state.status = 'running'; state.turnId = randomUUID(); save();
    try {
      const text = queue.shift();
      resolvePolicy({ env: process.env, cwd: opt.cwd, connector: opt.connector, model: opt.model });
      const result = await client.prompt(text);
      if (closing) return;
      invalidate('turn completed'); state.lastTurnStatus = result.status; finishTurn(result.text);
    } catch (error) {
      if (closing) return;
      invalidate('turn failed'); state.lastTurnStatus = 'failed';
      emit('error', { source: 'agent', message: error.message }, { turnId: state.turnId, summary: error.message });
      finishTurn(`[broker] ${error.message}`);
    } finally {
      if (!closing) { running = false; state.status = 'idle'; state.turnId = null; lastActivity = Date.now(); save(); void pump(); }
    }
  }
  async function control(command) {
    if (command.v !== 1 || !command.payload || typeof command.payload !== 'object') throw Error('Invalid typed inbox command');
    const { type, payload } = command;
    if (['exit', 'interrupt'].includes(type)) {
      queue.length = 0; invalidate(type);
      if (type === 'exit') { await done('done'); return; }
      if (running) await client.interrupt();
      return;
    }
    if (!['answer', 'approve', 'deny'].includes(type)) throw Error('Unknown inbox command');
    const entry = pending.get(payload.requestId);
    if (!entry) throw Error('Stale or resolved request ID');
    if ((type === 'answer') !== (entry.type === 'question')) throw Error('Wrong response type for request');
    const result = interactiveResult(opt.agent, entry, payload, type);
    client.respond(entry.rpcId, result); resolve(payload.requestId, type);
  }
  function poll() {
    if (closing) return;
    // A renderer on the other platform cannot probe our PID.
    if (opt.agent === 'antigravity' && running && Date.now() - lastStateWriteAt >= 30000) save();
    for (const value of takeInbox()) {
      lastActivity = Date.now();
      const command = typeof value === 'object' ? value : ['/exit', '/interrupt'].includes(value) ? { v: 1, type: value.slice(1), payload: {} } : null;
      if (command) void control(command).catch(error => emit('error', { source: 'inbox', commandId: command.id, message: error.message }, { summary: error.message }));
      else {
        if (running) log('steer=false: message queued for next turn');
        queue.push(value);
      }
    }
    void pump();
    if (booted && !running && !queue.length && Date.now() - lastActivity > opt.idleMin * 60000) void done('done', 0, 'idle');
  }
  const ticker = setInterval(poll, Number(process.env.BROKER_POLL_MS || 250));
  const exit = done;
  shutdownCodex = async (status, code, reason) => {
    if (closing) return;
    closing = true; clearInterval(ticker); invalidate('agent exited');
    try { await client.close(); }
    catch (error) { log(`close: ${error.message}`); }
    shutdownCodex = null; exit(status, code, reason);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => void done('done'));
  const effectiveMode = opt.agent === 'antigravity'
    ? (opt.mode ?? (opt.sandbox !== 'read-only' && policy.defaultMode !== 'default' ? policy.defaultMode : undefined))
    : opt.mode;
  client = connectInteractive({ agent: opt.agent, env: process.env, cwd: workerCwd, wslDistro: policy.wslDistro,
    model: opt.model, effort: opt.effort, mode: effectiveMode,
    sandbox: opt.sandbox, network: opt.network,
    sessionId: opt.resume ? state.sessionId : undefined, spawn, log,
    onSession: id => { state.sessionId = id; save(); },
    onRequest: msg => {
      if (resolved.has(msg.id) || [...pending.values()].some(e => e.rpcId === msg.id)) return;
      if (closing || !running || (msg.params.sessionId && msg.params.sessionId !== state.sessionId)) {
        client.respond(msg.id, undefined, { code: -32602, message: 'No active agent turn' }); return;
      }
      const entry = interactiveRequest(opt.agent, msg);
      if (!entry) { client.respond(msg.id, undefined, { code: -32601, message: 'Unsupported agent request' }); return; }
      let permissions = opt;
      if (opt.agent === 'antigravity' && entry.type === 'approval') {
        try {
          const currentPolicy = resolvePolicy({ env: process.env, cwd: opt.cwd, connector: opt.connector, model: opt.model });
          permissions = { ...opt, ...currentPolicy };
        } catch (error) { log(`Permission policy: ${error.message}`); }
      }
      if (policy.wslDistro) permissions = { ...permissions, cwd: workerCwd, wslDistro: policy.wslDistro };
      const auto = interactiveSandboxDecision(opt.agent, entry, permissions);
      if (auto) {
        // Авто-одобрение/отказ по --sandbox: в events только аудит (approval.auto не будит оркестратора).
        client.respond(msg.id, interactiveResult(opt.agent, entry, {}, auto));
        emit('approval.auto', { ...entry.params, method: msg.method, decision: auto },
          { turnId: state.turnId, summary: `${auto === 'approve' ? 'auto-approved' : 'auto-denied'}: ${entry.summary}` });
        return;
      }
      const id = randomUUID(); pending.set(id, { ...entry, rpcId: msg.id });
      state.pendingRequests = [...pending.keys()]; save();
      emit(entry.type, { ...entry.params, method: msg.method }, { requestId: id, turnId: state.turnId, summary: entry.summary });
    },
    onUpdate: msg => { lastActivity = Date.now(); if (msg.method === 'request.cancelled') for (const [id, entry] of pending) if (entry.rpcId === msg.params.requestId) resolve(id, 'server cancelled'); },
    onDisconnect: reason => { if (!closing) { invalidate('disconnected'); emit('error', { source: 'transport', message: reason }); void done('error', 1); } }
  });
  client.ready.then(() => {
    booted = true; state.status = 'idle'; save();
    if (!opt.resume) queue.push(fs.readFileSync(opt.prompt, 'utf8'));
    poll();
  }).catch(error => { emit('error', { source: 'boot', message: error.message }); void done('error', 1); });
}

}
async function runSendWait(mode, args) {
  // Оркестратор живёт короче хода агента и не получает сигнал о его конце; эти подкоманды ждут
  // роста счётчика turns в state.json и печатают итог хода. Только файлы, без зависимостей.
  const sub = { name: undefined, state: undefined, message: undefined, text: undefined, timeoutMin: 120 };
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    const v = () => { const value = args[++i]; if (!value || value.startsWith('--')) throw Error(`Missing value for ${k}`); return value; };
    if (k === '--name') sub.name = v();
    else if (k === '--state') sub.state = v();
    else if (k === '--message') sub.message = v();
    else if (k === '--text') sub.text = v();
    else if (k === '--timeout-min') sub.timeoutMin = Number(v());
    else if (k === '--notify' && mode === 'send') sub.notify = true;
    else throw new Error(`unknown arg ${k}`);
  }
  if (!sub.name || !sub.state) { console.error(`usage: broker.js ${mode} --name X --state DIR` + (mode === 'send' ? ' (--message FILE | --text "...") [--notify]' : '') + ' [--timeout-min 120]'); process.exit(2); }
  if (!/^[\w-]+$/.test(sub.name)) throw Error('Invalid agent name');
  if (!Number.isFinite(sub.timeoutMin) || sub.timeoutMin <= 0) throw Error('Invalid --timeout-min');
  if (mode === 'send' && !sub.message && sub.text === undefined) { console.error('broker.js send: нужен --message FILE или --text "..."'); process.exit(2); }
  const dir = path.resolve(sub.state);
  const basePath = path.join(dir, sub.name);
  const stateFile = `${basePath}.state.json`;
  let lastSeen = null;
  const readState = () => {
    try { return (lastSeen = JSON.parse(fs.readFileSync(stateFile, 'utf8'))); }
    catch (error) { return error.code === 'ENOENT' ? null : lastSeen; }
  };
  const initial = readState();
  if (!initial) { console.error(`broker.js ${mode}: нет ${stateFile} - брокер не запускался`); process.exit(1); }
  let revived;
  let spawnError;
  const mesh = require('../../src/agents/mesh');
  const initialEvents = sub.notify ? null : new Set(mesh.readEvents(`${basePath}.events.jsonl`).map(e => e.id));
  const sentText = mode === 'send' ? (sub.message ? fs.readFileSync(sub.message, 'utf8') : sub.text) : null;
  const exiting = sentText?.trim() === '/exit';
  if (sub.notify && (exiting || sentText.trim() === '/interrupt')) throw Error('Use the exit or interrupt command for broker controls');
  if (mode === 'send' && !['/exit', '/interrupt'].includes(sentText.trim())) {
    resolvePolicy({ env: process.env, cwd: initial.launch?.cwd, connector: initial.launch?.connector || initial.connector || initial.agent, model: initial.launch?.model ?? initial.model });
  }
  if (!alive(initial.pid)) {
    if (mode !== 'send') throw Error(`broker.js ${mode}: процесс брокера ${initial.pid} не жив (status ${initial.status})`);
    if (!(initial.agent === 'codex' ? initial.threadId : ['kimi', 'claude', 'opencode', 'antigravity'].includes(initial.agent) && initial.sessionId)) throw Error('broker.js send: процесс не жив; нет сохранённого threadId/sessionId для продолжения');
    if (!initial.launch) throw Error('broker.js send: нет сохранённых параметров запуска; перезапустите брокер явно');
    const connector = initial.launch.connector || initial.connector || initial.agent;
    const launch = [__filename, '--resume', '--agent', connector, '--name', sub.name, '--state', dir];
    for (const [key, flag] of Object.entries({ cwd: '--cwd', model: '--model', effort: '--effort', mode: '--mode', sandbox: '--sandbox', approvalPolicy: '--approval-policy', idleMin: '--idle-min' })) {
      if (initial.launch[key] !== undefined) launch.push(flag, String(initial.launch[key]));
    }
    for (const flag of ['network', 'search', 'kimiPrint']) if (initial.launch[flag]) launch.push(flag === 'kimiPrint' ? '--kimi-print' : `--${flag}`);
    for (const profile of initial.launch.claudeConfigDirs || []) launch.push('--claude-config-dir', profile);
    revived = spawn(process.execPath, launch, { detached: true, windowsHide: true, stdio: 'ignore', cwd: initial.launch.cwd, env: process.env });
    revived.on('error', error => { spawnError = error; });
    if (sub.notify) await require('node:events').once(revived, 'spawn');
    revived.unref();
  }
  if (mode === 'send') {
    const text = sentText;
    if (initial.status === 'running' && initial.capabilities?.steer === false && !['/exit', '/interrupt'].includes(text.trim())) console.error('[broker] steer=false: message queued for the next turn');
    const inboxDir = `${basePath}.inbox`;
    fs.mkdirSync(inboxDir, { recursive: true });
    const tmp = path.join(inboxDir, `.tmp-${process.pid}-${Date.now()}`);
    fs.writeFileSync(tmp, text);
    // Имя по возрастанию: нулёвый timestamp + pid, чтобы не пересекаться с соседними писателями.
    mesh.renameSyncRetry(tmp, path.join(inboxDir, `${String(Date.now()).padStart(15, '0')}-${process.pid}`));
    if (sub.notify) {
      process.stdout.write(`queued message for ${sub.name}\n`);
      return;
    }
  }
  const baseline = initial.turns || 0;
  const deadline = Date.now() + sub.timeoutMin * 60_000;
  const pollMs = Number(process.env.BROKER_POLL_MS ?? 1500);
  for (;;) {
    const s = readState() ?? {};
    if (spawnError) throw spawnError;
    // Конец хода: turns вырос и агент больше не в работе. Steer во время хода тоже дождётся конца.
    const events = mesh.readEvents(`${basePath}.events.jsonl`);
    const exitEvent = exiting && events.find(e => !initialEvents.has(e.id) && e.type === 'agent.exited' && e.payload?.pid === s.pid);
    if (exiting ? exitEvent : (s.turns || 0) > baseline && ['idle', 'done', 'error'].includes(s.status)) {
      const completion = events.find(e => e.id === s.lastCompletionEvent) || events.findLast(e => !initialEvents.has(e.id) && e.type === 'turn.completed');
      mesh.ackDelivered(dir, [completion?.id, exitEvent?.id].filter(Boolean));
      process.stdout.write(fs.existsSync(`${basePath}.out.md`) ? fs.readFileSync(`${basePath}.out.md`, 'utf8') : '');
      process.exit(0);
    }
    if (!alive(revived?.pid ?? s.pid ?? initial.pid)) { console.error(`broker.js ${mode}: процесс брокера ${revived?.pid ?? s.pid ?? initial.pid} завершился до конца хода`); process.exit(1); }
    if (Date.now() > deadline) { console.error(`broker.js ${mode}: таймаут ${sub.timeoutMin} мин, ход не завершился (turns ${s.turns ?? '?'} из ${baseline})`); process.exit(1); }
    await require('node:timers/promises').setTimeout(pollMs);
  }
}
}
