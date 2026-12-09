'use strict';
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { connectInteractive, antigravityExecutable } = require('../agents/interactive-client');

const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const syncMark = /\[session-sync:v2:([a-f0-9]{64}|seed)\]/g;
const seedMark = '[session-sync:v2:seed]';

function seedMessages(text) {
  // Antigravity truncates large steps in the transcript used to confirm persistence.
  return (text.match(/[\s\S]{1,16384}/gu) || ['']).map(part => `${seedMark}\n${part}`);
}

function seedMessage(content) {
  const wrapped = content.match(/^<USER_REQUEST>\n([\s\S]*)\n<\/USER_REQUEST>(?:\n|$)/);
  return wrapped?.[1] ?? content;
}

function normalizeSeed(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\p{Private_Use}/gu, '');
}

function fromHook(input) {
  if (!idPattern.test(input?.conversationId || '') || input.rootConversationId !== input.conversationId
    || !path.isAbsolute(input.cwd || '') || !path.isAbsolute(input.transcriptPath || '')) return null;
  const project = input.workspacePaths?.[0];
  const relative = typeof project === 'string' && path.isAbsolute(project) ? path.relative(project, input.cwd) : '..';
  const cwd = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? input.cwd : project;
  if (input.hookEventName === 'PreInvocation' && input.invocationNum !== 0) return null;
  if (input.hookEventName === 'Stop' && input.fullyIdle === false) return null;
  return { cwd, launch_cwd: input.cwd, session_id: input.conversationId, transcript_path: input.transcriptPath, hook_event_name: input.hookEventName };
}

function transcriptPaths(home, id) {
  const logs = path.join(home, 'brain', id, '.system_generated', 'logs');
  return ['transcript_full.jsonl', 'transcript.jsonl'].map(file => path.join(logs, file));
}

function hooksFile(home) { return path.join(path.dirname(home), 'config', 'hooks.json'); }

const syncHookName = 'agent-kit-session-sync';
function syncHandler() {
  const slash = value => value.replaceAll('\\', '/');
  const command = `"${slash(process.execPath)}" "${slash(path.resolve(__dirname, '../../scripts/agents/sync.js'))}" hook antigravity`;
  return [{ type: 'command', command, timeout: 30 }];
}

async function registered(config, samePath) {
  async function read(file) {
    try { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return {}; throw error; }
  }
  const hooks = (await read(hooksFile(config.antigravityHome)))?.[syncHookName];
  if (!Array.isArray(hooks?.PreInvocation) || hooks.enabled === false) return false;
  const projects = await read(path.join(config.antigravityHome, 'cache', 'last_conversations.json'));
  return Object.entries(projects || {}).some(([cwd, id]) => path.isAbsolute(cwd) && idPattern.test(id) && samePath(cwd, config.cwd));
}

function seed(endpoint, config, { env, deadline, runAntigravity = execFile }) {
  const timeout = Math.min(5000, deadline - Date.now());
  if (timeout <= 0) throw Error('Antigravity mirror deadline reached');
  const provider = JSON.stringify({ modelProvider: 'gemini' });
  const args = ['--conversation', endpoint.id, '--settings', provider, '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands'];
  // The hook terminates the turn. The dummy key and loopback endpoint keep inference offline even if hooks are disabled.
  const offline = { ...env, CLAUDE_CONFIG_DIR: config.claudeHome, CODEX_HOME: config.codexHome, SESSION_SYNC_ANTIGRAVITY_SEED: endpoint.id,
    SESSION_SYNC_SEED_STATE_DIR: config.stateDir, SESSION_SYNC_SEED_CWD: config.cwd,
    GEMINI_API_KEY: 'agent-kit-offline-bootstrap', GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:0', DO_NOT_TRACK: '1',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', http_proxy: '', https_proxy: '', all_proxy: '', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
  return new Promise((resolve, reject) => {
    const child = runAntigravity(antigravityExecutable(env), args, { cwd: config.cwd, env: offline, timeout, windowsHide: true },
      error => error ? reject(Error(`Antigravity bootstrap failed (${error.killed ? `timeout after ${timeout} ms` : error.code ?? error.signal ?? 'process error'})`)) : resolve());
    child.stdin.on('error', () => {}); // Wait for execFile to report the process exit if the child closes stdin early.
    child.stdin.end(JSON.stringify({ event: 'user', message: { content: endpoint.seedTitle } }) + '\n');
  });
}

async function createMirror(endpoint, config, { checkpoint, env, connectAntigravity = connectInteractive, deadline, seedPresent, ...options }) {
  if (endpoint.id && await seedPresent()) return;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-kit-agy-sync-'));
  const app = path.join(home, '.gemini', 'antigravity-cli');
  try {
    // Keep the native conversation store while avoiding user MCP and plugin startup during import.
    const hooks = hooksFile(app);
    await fs.mkdir(path.dirname(hooks), { recursive: true });
    await fs.writeFile(hooks, JSON.stringify({ [syncHookName]: { PreInvocation: syncHandler() } }), { mode: 0o600 });
    await fs.symlink(config.antigravityHome, app, process.platform === 'win32' ? 'junction' : 'dir');
    env = { ...env, HOME: home, USERPROFILE: home };
    if (!endpoint.id) {
      let id;
      const client = connectAntigravity({ agent: 'antigravity', cwd: config.cwd, env,
        timeout: Math.max(1, Math.min(3000, deadline - Date.now())), onSession: value => { id = value; }, onRequest() {} });
      try {
        await client.ready;
        if (!idPattern.test(id || '')) throw Error('Invalid Antigravity conversation ID');
        endpoint.id = id;
        await checkpoint();
      } finally { await client.close(); }
      if (await seedPresent()) return;
    }
    await seed(endpoint, config, { ...options, env, deadline });
    if (!await seedPresent()) throw Error('Antigravity did not persist the mirror context');
  } finally {
    await fs.unlink(app).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await fs.rm(home, { recursive: true, force: true });
  }
}

function messages(row) {
  if (row.status !== 'DONE' || typeof row.content !== 'string') return null;
  if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') {
    const text = row.content.match(/^<USER_REQUEST>\s*\n([\s\S]*?)\n<\/USER_REQUEST>(?:\s*\n|$)/)?.[1];
    return { role: 'user', text: (text ?? row.content).trim() };
  }
  if (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL') return { role: 'assistant', text: row.content };
  return null;
}

function acknowledgements(records) {
  const marks = new Set();
  for (const row of records) {
    if (row.source !== 'SYSTEM_SDK' || row.type !== 'USER_INPUT' || typeof row.content !== 'string') continue;
    for (const [, key] of row.content.matchAll(syncMark)) marks.add(key);
  }
  return marks;
}

module.exports = { idPattern, seedMark, seedMessages, seedMessage, normalizeSeed, fromHook, transcriptPaths, hooksFile, syncHookName, syncHandler, registered, createMirror, messages, acknowledgements };
