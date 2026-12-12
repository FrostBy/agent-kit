'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { ROOT, locations, readManifest, fileHash, run } = require('../../scripts/codex/common');
const installer = require('../../install');
const tools = require('./tools');
const wsl = require('./wsl');
const codex = require('./codex');
const policy = require('../agents/model-policy');

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
function json(file) {
  if (!fs.existsSync(file)) return {};
  try {
    const data = JSON.parse(read(file).replace(/^\uFEFF/, ''));
    if (object(data)) return data;
  } catch { /* Do not include private configuration fragments in errors. */ }
  throw Error('Invalid JSON object in ' + file);
}
const encode = value => JSON.stringify(value, null, 2) + '\n';
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(obj, k)).map(k => [k, obj[k]]));
const claudeKeys = ['language', 'model', 'theme', 'verbose', 'voiceEnabled', 'autoCompactWindow', 'autoUpdatesChannel', 'includeCoAuthoredBy', 'permissions', 'effortLevel'];
const agyKeys = ['agentMode', 'allowNonWorkspaceAccess', 'colorScheme', 'editor', 'permissions', 'pickerGrouping', 'queuedMessages', 'toolPermission', 'enableTerminalSandbox', 'voice'];
const layoutKeys = ['lines', 'separator', 'gapAfter', 'maxLines', 'money', 'lang', 'icons', 'color', 'links', 'thresholds', 'usageTtl', 'todayTtl', 'colors', 'widgets', 'subagent'];
const roots = env => {
  const home = path.resolve(env.HOME || env.USERPROFILE || os.homedir());
  const claude = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
  return {
    home, claude, claudeJson: path.join(claude === path.join(home, '.claude') ? home : claude, '.claude.json'),
    codex: path.resolve(env.CODEX_HOME || path.join(home, '.codex')),
    antigravity: path.join(home, '.gemini', 'antigravity-cli'),
    shared: path.join(home, '.gemini', 'config'), agents: path.join(home, '.agents'),
    policy: path.join(home, '.config', 'agent-kit', 'agents.json'),
  };
};

function merge(current, next) {
  if (!object(current) || !object(next)) return next;
  const out = { ...current };
  for (const [k, v] of Object.entries(next)) {
    if (['__proto__', 'prototype', 'constructor'].includes(k)) throw Error('Invalid profile key');
    out[k] = Object.hasOwn(current, k) ? merge(current[k], v) : v;
  }
  return out;
}

function readContent(dirs) {
  const files = {};
  function visit(base, name) {
    const file = path.join(dirs[base], name);
    if (!fs.existsSync(file)) return;
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) {
        if (!child.startsWith('.') && !['node_modules', '__pycache__'].includes(child)) visit(base, name + '/' + child);
      }
    } else if (stat.isFile() && /\.(md|toml|rules|js|cjs|mjs|py|sh|txt|yaml|yml|json)$/i.test(name)
      && !/(^|\/)(auth|credentials?|secrets?|tokens?|settings|mcp_config)\./i.test(name)) {
      files[base + '/' + name] = read(file);
    }
  }
  for (const base of ['claude', 'codex']) {
    visit(base, base === 'claude' ? 'CLAUDE.md' : 'AGENTS.md');
    for (const folder of ['agents', 'rules', 'skills']) visit(base, folder);
  }
  visit('shared', 'AGENTS.md');
  visit('agents', 'skills');
  return files;
}

function contentPath(dirs, name) {
  const [base, ...parts] = name.split('/');
  const rel = parts.join('/');
  if (!/^(?:claude\/CLAUDE\.md|(?:codex|shared)\/AGENTS\.md|(?:claude|codex)\/(?:rules|agents)\/.+|(?:claude|codex|agents)\/skills\/.+)$/.test(name)
    || parts.some(p => !p || p.startsWith('.') || /[\\:\0]|[. ]$/.test(p))) throw Error('Invalid profile content path: ' + name);
  let file = dirs[base];
  for (const part of parts) {
    file = path.join(file, part);
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw Error('Refusing to overwrite linked profile content: ' + rel);
  }
  return file;
}

function capture({ env, platform, exec, log, includeContent }) {
  const d = roots(env);
  const c = json(path.join(d.claude, 'settings.json'));
  const a = json(path.join(d.antigravity, 'settings.json'));
  const h = json(path.join(d.shared, 'hooks.json'));
  const components = [];
  if (/statusline\.js|agent-kit/.test(c.statusLine?.command || '')) components.push('claude');
  if (a.statusLine?.command && (/statusline\.js|agent-kit/.test(a.statusLine.command)
    || fs.existsSync(path.join(d.antigravity, 'agent-kit-statusline.backup.json')))) components.push('antigravity');
  if (h['agent-kit-session-sync']?.enabled !== false && h['agent-kit-session-sync']) components.push('antigravity-sync');
  if (JSON.stringify(c.hooks || {}).includes('mesh-hook.js')) components.push('broker');
  const toml = read(path.join(d.codex, 'config.toml'));
  if (toml.includes('# BEGIN AGENT-KIT SESSION-SYNC') || JSON.stringify(c.hooks || {}).includes('sync.js')) components.push('sync');
  const onSkip = (name, reason) => log('Skipped MCP ' + name + ': ' + reason);
  const servers = source => {
    const result = {};
    for (const [name, server] of Object.entries(source.mcpServers || {})) {
      const safe = codex.safeServer(name, { ...server, url: server.url ?? server.serverUrl }, onSkip);
      if (safe?.command || safe?.url) result[name] = { ...pick(server, ['type', 'disabled', 'timeoutSeconds']), ...safe };
    }
    return result;
  };
  const profile = { version: 1, tools: tools.capture({ env, platform, exec }), components,
    wsl: platform === 'win32' ? wsl.capture({ env }) : [], settings: {}, layouts: {}, mcp: {} };
  if (toml) {
    profile.settings.codex = codex.capture(toml, { env, onSkip });
    for (const [name, server] of Object.entries(profile.settings.codex.mcp_servers || {})) {
      if (/WindowsApps[\\/]|[\\/]Codex[\\/]app[\\/]resources[\\/]/i.test(server.command || '') || server.env?.SKY_CUA_NATIVE_PIPE) {
        delete profile.settings.codex.mcp_servers[name];
        onSkip(name, 'managed by the desktop application');
      }
    }
    if (profile.settings.codex.tui) delete profile.settings.codex.tui.status_line_command;
    if (!profile.tools.includes('python')) profile.tools.push('python');
  }
  if (Object.keys(c).length) profile.settings.claude = pick(c, claudeKeys);
  if (Object.keys(a).length) profile.settings.antigravity = pick(a, agyKeys);
  for (const key of ['claude', 'codex', 'antigravity']) {
    const file = path.join(d[key], 'statusline.json');
    if (fs.existsSync(file)) profile.layouts[key] = pick(json(file), layoutKeys);
  }
  for (const [key, file] of [['claude', d.claudeJson], ['antigravity', path.join(d.shared, 'mcp_config.json')]]) {
    if (read(file).trim()) profile.mcp[key] = servers(json(file));
  }
  if (fs.existsSync(d.policy)) profile.broker = policy.read(d.policy);
  const map = path.join(d.codex, 'agent-kit', 'sync-profiles.json');
  if (fs.existsSync(map)) profile.syncProfiles = json(map);
  if (includeContent) profile.files = readContent(d);
  const dirs = locations({}, env);
  const state = json(path.join(dirs.standalone, 'agent-statusline-state.json'));
  const build = json(path.join(dirs.native, 'metadata', 'build.json'));
  if (state.customSha256 && state.customSha256 === build.sha256 && build.version === readManifest().version) {
    profile.components.push(...build.features);
    profile.dev = path.basename(path.dirname(build.binary)) === 'debug';
    for (const tool of ['git', 'codex', 'rust', 'msvc']) if (!profile.tools.includes(tool)) profile.tools.push(tool);
  }
  // Home and checkout paths may appear in executable paths and MCP arguments.
  return JSON.parse(JSON.stringify(profile, (key, value) => {
    if (typeof value !== 'string') return value;
    for (const [from, to] of [[ROOT, '@kit'], [d.home, '@home']]) {
      const normalized = value.replaceAll('\\', '/'), base = from.replaceAll('\\', '/');
      if (normalized.startsWith(base + '/')) return to + normalized.slice(base.length);
    }
    return value;
  }));
}

function validate(profile, options) {
  const keys = ['version', 'tools', 'components', 'dev', 'wsl', 'settings', 'layouts', 'broker', 'mcp', 'files', 'syncProfiles'];
  if (!object(profile) || profile.version !== 1 || Object.keys(profile).some(k => !keys.includes(k))) throw Error('Expected an Agent Kit version 1 profile');
  if (!Array.isArray(profile.components) || !profile.components.every(k => typeof k === 'string')) throw Error('Expected components array');
  if (profile.dev !== undefined && typeof profile.dev !== 'boolean') throw Error('Expected a boolean dev setting');
  tools.validate(profile.tools || []);
  wsl.validate(profile.wsl || []);
  if (profile.wsl?.length && options.platform !== 'win32') throw Error('Apply Windows WSL routes on Windows');
  const selection = installer.resolveSelection({ only: profile.components }, options.platform);
  for (const k of ['settings', 'layouts', 'mcp', 'files', 'syncProfiles', 'broker']) {
    if (profile[k] !== undefined && !object(profile[k])) throw Error('Invalid section ' + k);
  }
  const d = roots(options.env);
  for (const [name, text] of Object.entries(profile.files || {})) {
    contentPath(d, name);
    if (typeof text !== 'string') throw Error('Expected text for ' + name);
  }
  for (const [section, allowed] of [['settings',['claude','antigravity','codex']],['layouts',['claude','antigravity','codex']],['mcp',['claude','antigravity']]]) {
    for (const [name, value] of Object.entries(profile[section] || {})) {
      if (!allowed.includes(name) || !object(value)) throw Error('Invalid ' + section + ' entry: ' + name);
    }
  }
  for (const [project, dir] of Object.entries(profile.syncProfiles || {})) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || !path.isAbsolute(project)) throw Error('Use absolute project and Claude directory paths in syncProfiles');
  }
  return selection;
}

function expand(profile, env) {
  const missing = new Set(), d = roots(env);
  function visit(value, secrets) {
    if (Array.isArray(value)) return value.map(v => visit(v, secrets));
    if (object(value)) return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, visit(v, secrets || k === 'mcp' || k === 'mcp_servers')]));
    if (typeof value !== 'string') return value;
    if (value.startsWith('@home/')) value = path.join(d.home, value.slice(6));
    if (value.startsWith('@kit/')) value = path.join(ROOT, value.slice(5));
    if (!secrets) return value;
    return value.replace(/\$\{([a-zA-Z_]\w*)\}/g, (token, key) => {
      if (!env[key]) { missing.add(key); return token; }
      return env[key];
    });
  }
  const resolved = visit(profile, false);
  const skipped = [];
  for (const servers of [resolved.settings?.codex?.mcp_servers, resolved.mcp?.claude, resolved.mcp?.antigravity]) {
    for (const [name, server] of Object.entries(servers || {})) {
      if (!object(server)) throw Error('Invalid MCP entry: ' + name);
      if (/\$\{[a-zA-Z_]\w*\}/.test(JSON.stringify(server))) {
        delete servers[name];
        skipped.push(name);
      } else if (process.platform === 'win32' && server.command === 'npx') {
        server.args = ['/c', 'npx', ...(server.args || [])];
        server.command = 'cmd';
      }
    }
  }
  return { profile: resolved, missing: [...missing], skipped: [...new Set(skipped)] };
}

function stage(profile, options) {
  const { env } = options, d = roots(env);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-kit-setup-'));
  const changes = new Map();
  function set(file, after) {
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) file = fs.realpathSync(file);
    const before = fs.existsSync(file) ? read(file) : null;
    if (before !== after) changes.set(file, { before, after });
  }
  function update(file, value) {
    if (!value || !Object.keys(value).length) return;
    const current = read(file).trim() ? json(file) : {}, next = merge(current, value);
    if (!isDeepStrictEqual(current, next)) set(file, encode(next));
  }
  const configs = profile.settings || {};
  const validateKeys = (settings, keys) => {
    if (settings && Object.keys(settings).some(k => !keys.includes(k))) throw Error('Unsupported client setting');
  };
  try {
    validateKeys(configs.claude, claudeKeys);
    validateKeys(configs.antigravity, agyKeys);
    for (const [key, data] of Object.entries(profile.layouts || {})) {
      validateKeys(data, layoutKeys);
      if (data.lines && (!Array.isArray(data.lines) || !data.lines.every(Array.isArray))) throw Error('Invalid layout rows');
      update(path.join(d[key], 'statusline.json'), data);
    }
    if (profile.broker) {
      const file = path.join(tmp, 'agents.json');
      fs.writeFileSync(file, encode(profile.broker), { mode: 0o600 });
      policy.read(file);
      update(d.policy, profile.broker);
    }
    if (profile.syncProfiles) update(path.join(d.codex, 'agent-kit', 'sync-profiles.json'), profile.syncProfiles);
    for (const [name, text] of Object.entries(profile.files || {})) set(contentPath(d, name), text);
    if (Object.keys(profile.mcp?.claude || {}).length) update(d.claudeJson, { mcpServers: profile.mcp.claude });
    if (Object.keys(profile.mcp?.antigravity || {}).length) update(path.join(d.shared, 'mcp_config.json'), { mcpServers: profile.mcp.antigravity });
    return { tmp, d, changes, set };
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
}

async function prepare(profile, selection, options) {
  const { tmp, d, changes, set } = stage(profile, options);
  try {
    const targets = {
      claude: path.join(d.claude, 'settings.json'),
      codex: path.join(d.codex, 'config.toml'),
      antigravity: path.join(d.antigravity, 'settings.json'),
      hooks: path.join(d.shared, 'hooks.json'),
    };
    const env = { ...options.env, HOME: tmp, USERPROFILE: tmp, CLAUDE_CONFIG_DIR: path.join(tmp, '.claude'), CODEX_HOME: path.join(tmp, '.codex') };
    const scratch = roots(env);
    const files = {
      claude: path.join(scratch.claude, 'settings.json'),
      codex: path.join(scratch.codex, 'config.toml'),
      antigravity: path.join(scratch.antigravity, 'settings.json'),
      hooks: path.join(scratch.shared, 'hooks.json'),
    };
    const originals = {};
    for (const [name, file] of Object.entries(files)) {
      let text = originals[name] = read(targets[name]);
      const settings = profile.settings?.[name];
      if (settings && Object.keys(settings).length) {
        if (name === 'codex') text = codex.merge(text, settings, { env: options.env });
        else {
          const previous = json(targets[name]), next = merge(previous, settings);
          if (!isDeepStrictEqual(previous, next)) text = encode(next);
        }
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (text) fs.writeFileSync(file, text, { mode: 0o600 });
    }
    const ids = selection.selected.filter(x => !selection.features.some(f => f.id === x.id)).map(x => x.id);
    if (ids.length) await installer.main(['--yes', '--only', ids.join(',')], {
      env, platform: options.platform, log() {},
      exec(command, args) { run(command, args, { env, cwd: ROOT }); },
    });
    for (const [name, file] of Object.entries(files)) {
      const after = read(file);
      if (after === originals[name] || (name !== 'codex' && originals[name]
        && isDeepStrictEqual(json(file), json(targets[name])))) continue;
      if (read(targets[name]) !== originals[name]) throw Error('Concurrent modification: ' + targets[name]);
      set(targets[name], after);
    }
    for (const [key, file] of [['claude', 'statusline.backup.json'], ['antigravity', 'agent-kit-statusline.backup.json']]) {
      const backup = path.join(scratch[key], file), dest = path.join(d[key], file);
      if (fs.existsSync(backup) && !fs.existsSync(dest)) set(dest, read(backup));
    }
    return changes;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function apply(changes, log) {
  const batch = crypto.randomUUID(), written = [];
  function replace(file, content) {
    const tmp = file + '.' + batch + '.tmp';
    try {
      fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  try {
    for (const [file, { before, after }] of changes) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if ((fs.existsSync(file) ? read(file) : null) !== before) throw Error('Concurrent modification: ' + file);
      if (before !== null) {
        const backup = file + '.agent-kit-backup-' + batch;
        fs.writeFileSync(backup, before, { flag: 'wx', mode: 0o600 });
        log('Backup: ' + backup);
      }
      replace(file, after);
      written.push(file);
    }
  } catch (error) {
    for (const file of written.reverse()) {
      const { before, after } = changes.get(file);
      if (read(file) !== after) continue;
      if (before === null) fs.unlinkSync(file);
      else replace(file, before);
    }
    throw error;
  }
}

function patchesReady(selection, env, dev) {
  if (!selection.features.length) return true;
  const dirs = locations({ features: selection.features.map(f => f.id).join(',') }, env);
  const meta = json(path.join(dirs.native, 'metadata', 'build.json'));
  const state = json(path.join(dirs.standalone, 'agent-statusline-state.json'));
  const live = path.join(dirs.standalone, 'current', 'bin', 'codex.exe');
  return meta.featureHash === dirs.featureHash && state.customSha256 === meta.sha256
    && path.basename(path.dirname(meta.binary)) === (dev ? 'debug' : 'release')
    && fs.existsSync(live) && fileHash(live) === meta.sha256;
}

function parse(args) {
  const options = { action: args[0]?.startsWith('-') ? 'install' : args.shift() };
  if (!['export-profile', 'install', 'doctor'].includes(options.action)) throw Error('Unknown setup action');
  while (args.length) {
    const arg = args.shift(), [key, inline] = arg.split(/=(.*)/s);
    if (arg === '--dry-run' && options.action === 'install') options.dryRun = true;
    else if (arg === '--include-content' && options.action === 'export-profile') options.includeContent = true;
    else if (key === (options.action === 'export-profile' ? '--out' : '--profile')) {
      const value = inline ?? args.shift();
      if (options.file || !value || value.startsWith('-')) throw Error('Expected one filename after ' + key);
      options.file = path.resolve(value);
    } else throw Error('Unknown option: ' + arg);
  }
  return options;
}

async function main(args, options) {
  const opts = { ...options, ...parse([...args]) };
  const { log, action, file, dryRun, platform, exec } = opts;
  if (action === 'export-profile') {
    const data = capture(opts);
    const output = file || path.resolve('my-setup.json');
    fs.writeFileSync(output, encode(data), { flag: 'wx', mode: 0o600 });
    log('Private setup profile: ' + output);
    const { missing } = expand(data, {});
    if (missing.length) log('MCP environment variables: ' + missing.join(', '));
    return;
  }
  if (action === 'install' && !file && !opts.input) throw Error('Expected --profile FILE');
  if (file && !fs.existsSync(file)) throw Error('Profile not found: ' + file);
  const input = opts.input || (file ? json(file) : capture(opts));
  const { profile, missing, skipped } = expand(input, opts.env);
  const selection = validate(profile, opts);
  const packages = [...(profile.tools || [])], routes = profile.wsl || [];
  const patched = patchesReady(selection, opts.env, profile.dev);
  if (profile.settings?.codex && !packages.includes('python')) packages.push('python');
  if (selection.features.length && fs.existsSync(path.join(ROOT, '.native/toolchain/bin/cargo.exe'))) {
    const key = Object.keys(opts.env).find(k => k.toLowerCase() === 'path') || 'PATH';
    opts.env = { ...opts.env, [key]: path.join(ROOT, '.native/toolchain/bin') + path.delimiter + (opts.env[key] || '') };
  }
  const checks = tools.doctor(packages, opts);
  const needed = checks.filter(c => !c.ok).map(c => c.name);
  if (!patched && packages.includes('codex') && !needed.includes('codex')) {
    const { standalone } = locations({}, opts.env);
    const stock = path.join(standalone, 'releases', readManifest().version + '-x86_64-pc-windows-msvc', 'bin', 'codex.exe');
    if (!fs.existsSync(stock)) needed.push('codex');
  }
  const needsPython = needed.includes('python') && profile.settings?.codex;
  if (needsPython && (dryRun || action === 'doctor')) {
    log('Codex TOML check deferred until Python 3.11+ is available.');
    delete profile.settings.codex;
  }
  if (action === 'doctor') {
    if (!file && !checks.some(c => ['claude', 'codex', 'antigravity', 'opencode', 'kimi'].includes(c.name))) {
      checks.push({ name: 'CLI', ok: false, detail: 'No supported CLI found' });
    }
    checks.push(...wsl.doctor(routes, opts));
    if (file && missing.length) checks.push({ name: 'MCP environment', ok: false, detail: missing.join(', ') });
    if (selection.features.length) checks.push({ name: 'Codex patches', ok: patched, detail: readManifest().version });
    if (file) {
      const changes = await prepare(profile, selection, opts);
      for (const name of changes.keys()) checks.push({ name, ok: false, detail: 'Missing or differs from profile' });
    }
    log('Node ' + process.versions.node);
    for (const c of checks) log((c.ok ? 'OK ' : 'CHECK ') + c.name + ': ' + c.detail);
    if (checks.some(c => !c.ok)) throw Error('Doctor found setup issues');
    log('Profile checks passed.');
    return;
  }
  log('Components: ' + (profile.components.join(', ') || 'none'));
  if (missing.length) {
    log('Missing MCP environment variables: ' + missing.join(', '));
    log('Skipped MCP servers: ' + skipped.join(', ') + '. Set the variables and rerun to include them.');
  }
  if (needsPython && !dryRun) {
    tools.install(needed.filter(id => id === 'python' || id === 'uv'), opts);
    opts.env = tools.toolEnv(opts.env, platform, exec);
  }
  const changes = await prepare(profile, selection, opts);
  for (const name of changes.keys()) log((dryRun ? 'Would update ' : 'Updating ') + name);
  const build = !patched;
  if (build) log('Build Codex ' + readManifest().version + (profile.dev ? ' (dev)' : ' (release)'));
  tools.install(needed.filter(id => !needsPython || dryRun || !['python', 'uv'].includes(id)), opts);
  wsl.install(routes, opts);
  if (dryRun) return;
  if (build) {
    const env = tools.toolEnv(opts.env, platform, exec);
    opts.requirements({ env, platform, exec: (command, args) => exec(command, args, { env }) });
    const child = { cwd: ROOT, env, stdio: 'inherit' };
    const cli = path.join(ROOT, 'scripts/codex/cli.js');
    exec(process.execPath, [cli, 'build', '--features', selection.features.map(f => f.id).join(','), ...(profile.dev ? ['--dev'] : [])], child);
    exec(process.execPath, [cli, 'install'], child);
  }
  apply(changes, log);
  log('Updated ' + changes.size + ' profile files.');
}
module.exports = { main, capture, validate, expand, prepare, apply };
