'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { CODEX_DIR, readJson } = require('../util');
const broker = require('./broker');

const validId = value => typeof value === 'string' && /^[\w-]+$/.test(value);
const directory = (home, owner) => path.join(home, 'agent-kit', 'broker-status', owner);
const live = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

function publish(base, state, env = process.env) {
  const owner = state?.orchestrator?.id;
  if (state?.agent !== 'antigravity' || state.orchestrator?.agent !== 'codex' || !validId(owner)) return;
  const home = path.resolve(env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.codex'));
  const dir = directory(home, owner);
  const filename = path.join(dir, createHash('sha256').update(path.resolve(base)).digest('hex') + '.json');
  try {
    if (['done', 'error'].includes(state.status)) {
      try { fs.unlinkSync(filename); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    const snapshot = {
      name: path.basename(base), model: state.model || state.launch?.model || '',
      effort: state.effort || state.launch?.effort || '', status: state.status, pid: state.pid,
      platform: state.platform,
    };
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try { fs.writeFileSync(temporary, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 }); fs.renameSync(temporary, filename); }
    finally { fs.rmSync(temporary, { force: true }); }
  } catch { /* Status rendering must not interrupt a broker turn. */ }
}

function isCrossPlatform(state, platform = process.platform) {
  return state.platform ? state.platform !== platform : platform === 'linux' && state.windowsMount;
}

function load(input, accepts = () => true, home = CODEX_DIR) {
  let candidates;
  if (input.harness === 'codex') {
    if (!validId(input.session_id)) return null;
    const dir = directory(home, input.session_id);
    let entries;
    try { entries = fs.readdirSync(dir); } catch { return null; }
    candidates = entries.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
      const file = path.join(dir, name), state = readJson(file);
      try { return state && { ...state, updatedAt: fs.statSync(file).mtimeMs }; } catch { return null; }
    });
  } else {
    candidates = broker.agents(input.scratchpad_dir, 'antigravity');
  }
  const agents = candidates.filter(state => state && ['starting', 'running', 'reconnecting', 'idle'].includes(state.status)
    && Number.isInteger(state.pid) && state.pid > 0 && (isCrossPlatform(state) || live(state.pid)))
    .map(state => {
      const rawModel = state.model || state.launchModel || '';
      const match = /^(.*)-(low|medium|high|xhigh|max)$/i.exec(rawModel);
      const model = state.effort || !match ? rawModel : match[1];
      const effort = state.effort || match?.[2] || '';
      const idle = state.status === 'idle';
      return { name: state.name, input: { model: { display_name: model }, effort: { level: effort } },
        done: idle, updatedAt: idle || isCrossPlatform(state) ? state.updatedAt : Date.now() };
    });
  const selected = broker.select(agents, accepts);
  return selected.length ? { agents: selected } : null;
}

module.exports = { load, publish, isCrossPlatform };
