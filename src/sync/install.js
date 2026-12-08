'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { hooksFile } = require('./antigravity');
const { configuration, hookConfigs } = require('./index');
const BEGIN = '# BEGIN AGENT-KIT SESSION-SYNC';
const END = '# END AGENT-KIT SESSION-SYNC';

function tomlBlock(text, block) {
  const begins = [...text.matchAll(/^# BEGIN AGENT-KIT SESSION-SYNC\r?$/gm)];
  const ends = [...text.matchAll(/^# END AGENT-KIT SESSION-SYNC\r?$/gm)];
  // Refuse ambiguous ownership or markers hidden inside multiline TOML values.
  if (begins.length !== ends.length || begins.length > 1 || (begins.length && ends[0].index < begins[0].index)) throw Error('Ambiguous sync TOML markers');
  const { voiceSetting } = require('../../install');
  voiceSetting(text);
  if (begins.length) {
    const start = begins[0].index, end = ends[0].index + ends[0][0].length;
    let quote = '', triple = false;
    for (let i = 0; i < end; i++) {
      if (i === start && quote) throw Error('Sync markers inside TOML string');
      const char = text[i];
      if (quote) {
        if (quote === '"' && char === '\\') { i++; continue; }
        if (triple && text.slice(i, i + 3) === quote.repeat(3)) { quote = ''; triple = false; i += 2; }
        else if (!triple && char === quote) quote = '';
      } else if (char === '#') { while (i < end && text[i] !== '\n') i++; }
      else if (char === '"' || char === "'") { quote = char; triple = text.slice(i, i + 3) === char.repeat(3); if (triple) i += 2; }
    }
    if (quote) throw Error('Sync markers inside TOML string');
    return text.slice(0, start) + block + text.slice(end + (text[end] === '\n' ? 1 : 0));
  }
  return block ? text + (text && !text.endsWith('\n') ? '\n' : '') + block : text;
}

function configure({ env = process.env, remove = false, wsl = false, log = console.log } = {}) {
  if (wsl && process.platform !== 'win32') throw Error('Install the WSL hook from Windows');
  const config = configuration(process.cwd(), env);
  const resolve = file => { try { return fs.realpathSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; return file; } };
  const settingsFile = resolve(path.join(config.claudeHome, 'settings.json')), tomlFile = resolve(path.join(config.codexHome, 'config.toml'));
  const script = path.resolve(__dirname, '../../scripts/agents/sync.js');
  const defaults = hookConfigs(script);
  const withWsl = process.platform === 'win32' ? hookConfigs(script, { wsl: true }) : defaults;
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const beforeSettings = read(settingsFile), beforeToml = read(tomlFile);
  const settings = JSON.parse(beforeSettings || '{}');
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) || (settings.hooks && (typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)))) throw Error('Invalid Claude settings/hooks');
  const command = config => config.claude.hooks.SessionStart[0].hooks[0].command;
  const wslCommand = withWsl === defaults ? null : command(withWsl);
  const commands = new Set([command(defaults), command(withWsl)]);
  // Match only our command; unrelated hooks and edits made after installation survive removal.
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    if (!Array.isArray(groups) || groups.some(g => !g || !Array.isArray(g.hooks))) throw Error('Invalid Claude hook group');
    settings.hooks[event] = groups.map(group => ({
      ...group,
      hooks: group.hooks.filter(h => {
        if (wslCommand && h.command === wslCommand) wsl = true;
        return !commands.has(h.command);
      }),
    })).filter(group => group.hooks.length);
    if (!settings.hooks[event].length) delete settings.hooks[event];
  }
  const generated = wsl ? withWsl : defaults;
  if (!remove) {
    settings.hooks ||= {};
    for (const [event, entries] of Object.entries(generated.claude.hooks)) (settings.hooks[event] ||= []).push(...entries);
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  const afterSettings = remove && !beforeSettings ? '' : JSON.stringify(settings, null, 2) + '\n';
  const afterToml = tomlBlock(beforeToml, remove ? '' : `${BEGIN}\n${generated.codex}${END}\n`);
  // Validate both edits before writing either file, and roll back an interrupted second write.
  const changes = [[settingsFile, beforeSettings, afterSettings], [tomlFile, beforeToml, afterToml]].filter(([, a, b]) => a !== b);
  const written = [];
  function replace(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try { fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 }); fs.renameSync(temporary, file); }
    finally { fs.rmSync(temporary, { force: true }); }
  }
  try {
    for (const [file, before, after] of changes) {
      if (read(file) !== before) throw Error('Configuration changed concurrently');
      const existed = fs.existsSync(file);
      if (existed) fs.copyFileSync(file, `${file}.agent-kit-sync-backup-${Date.now()}-${randomUUID()}`, fs.constants.COPYFILE_EXCL);
      replace(file, after); written.push({ file, before, existed });
    }
  } catch (error) {
    for (const { file, before, existed } of written.reverse()) { if (existed) replace(file, before); else fs.unlinkSync(file); }
    throw error;
  }
  log(`Session sync ${remove ? 'removed' : 'installed'} (${changes.length} files changed). Transcripts and archives retained.`);
  return changes.length;
}
function configureAntigravity({ env = process.env, remove = false, log = console.log } = {}) {
  const { antigravityHome } = configuration(process.cwd(), env);
  const file = hooksFile(antigravityHome);
  const read = () => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; } };
  const before = read();
  const hooks = JSON.parse(before?.replace(/^\uFEFF/, '') || '{}');
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw Error('Invalid Antigravity hooks.json');
  const name = 'agent-kit-session-sync';
  if (remove && !Object.hasOwn(hooks, name)) return 0;
  const slash = value => value.replaceAll('\\', '/');
  const command = `"${slash(process.execPath)}" "${slash(path.resolve(__dirname, '../../scripts/agents/sync.js'))}" hook antigravity`;
  if (remove) delete hooks[name];
  else hooks[name] = Object.fromEntries(['PreInvocation', 'Stop'].map(event => [event, [{ type: 'command', command, timeout: 30 }]]));
  const after = JSON.stringify(hooks, null, 2) + '\n';
  if (after === before) return 0;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, after, { flag: 'wx', mode: 0o600 });
    if (read() !== before) throw Error('Antigravity hooks changed concurrently');
    if (before !== null) fs.copyFileSync(file, `${file}.agent-kit-sync-backup-${randomUUID()}`, fs.constants.COPYFILE_EXCL);
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  log(`Antigravity session sync hook ${remove ? 'removed' : 'installed'}.`);
  return 1;
}
module.exports = { configure, configureAntigravity, tomlBlock };
