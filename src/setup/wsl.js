'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run } = require('../../scripts/codex/common');

const marker = ':: agent-kit-wsl ';
const home = env => env.USERPROFILE || env.HOME || os.homedir();
const bin = env => path.join(home(env), '.local', 'bin');
const quote = value => `'${value.replace(/'/g, `'"'"'`)}'`;
const target = value => value.startsWith('$HOME/') ? `"$HOME"/${quote(value.slice(6))}` : value.startsWith('~/') ? `"$HOME"/${quote(value.slice(2))}` : quote(value);
const distroArgs = item => ['--distribution', item.distro, ...(item.user ? ['--user', item.user] : [])];

function validate(wsl) {
  if (!Array.isArray(wsl)) throw Error('wsl must be an array');
  const aliases = new Set();
  for (const item of wsl) {
    if (!item || !/^[a-z0-9][a-z0-9._-]*$/i.test(item.distro || '')) throw Error('Invalid WSL distro');
    if (item.user !== undefined && !/^[a-z_][a-z0-9_-]*[$]?$/i.test(item.user)) throw Error('Invalid WSL user');
    if (item.proxyEnv !== undefined && !/^[A-Z_][A-Z0-9_]*$/i.test(item.proxyEnv)) throw Error('Invalid WSL proxy environment variable');
    if (!item.launchers || typeof item.launchers !== 'object' || Array.isArray(item.launchers) || !Object.keys(item.launchers).length) throw Error('WSL launchers must be a nonempty object');
    for (const [alias, executable] of Object.entries(item.launchers)) {
      if (!/^[a-z][a-z0-9._-]*$/.test(alias) || aliases.has(alias)) throw Error('Invalid or duplicate WSL launcher');
      aliases.add(alias);
      if (typeof executable !== 'string' || !/^(?:\/|~\/|\$HOME\/)[a-z0-9._/+ -]+$/i.test(executable) || executable.split('/').includes('..')) throw Error('Invalid WSL executable path');
    }
    if (item.source !== undefined && (!item.source || typeof item.source.file !== 'string' || !path.isAbsolute(item.source.file) || typeof item.source.location !== 'string' || !path.isAbsolute(item.source.location))) throw Error('WSL source requires absolute file and location paths');
  }
  return wsl;
}

function execute(exec, args, env, input) {
  try { return String(exec('wsl.exe', args, { env: { ...env, WSL_UTF8: '1' }, ...(input === undefined ? {} : { input }), encoding: 'utf8' }) || '').replace(/\0/g, '').trim(); }
  catch { throw Error('WSL command failed; check the distro, user and required executable'); }
}

function proxyCheck(item, env) {
  if (item.proxyEnv && !env[item.proxyEnv]) throw Error(`Missing WSL proxy environment variable: ${item.proxyEnv}`);
}

function script(item, executable) {
  return '#!/bin/sh\n# agent-kit-wsl\nset -eu\n' + (item.proxyEnv ? `: "\${${item.proxyEnv}:?Required proxy environment variable is missing}"\nexport HTTP_PROXY="$${item.proxyEnv}" HTTPS_PROXY="$${item.proxyEnv}" ALL_PROXY="$${item.proxyEnv}"\nexport http_proxy="$${item.proxyEnv}" https_proxy="$${item.proxyEnv}" all_proxy="$${item.proxyEnv}"\n` : '') +
    `exec ${target(executable)} "$@"\n`;
}

function write(file, content) {
  if (fs.existsSync(file)) {
    if (!fs.lstatSync(file).isFile()) throw Error('WSL launcher destination must be a regular file');
    if (fs.readFileSync(file, 'utf8') === content) return;
    if (fs.existsSync(`${file}.bak`) && !fs.lstatSync(`${file}.bak`).isFile()) throw Error('WSL launcher backup must be a regular file');
    fs.copyFileSync(file, `${file}.bak`);
  }
  fs.writeFileSync(file, content);
}

function route(content, alias) {
  const marked = content.split(/\r?\n/).find(line => line.startsWith(marker));
  if (marked) {
    try { const item = JSON.parse(Buffer.from(marked.slice(marker.length), 'base64').toString('utf8')); validate([{ ...item, launchers: { [alias]: item.executable } }]); return { ...item, managed: true }; } catch { return null; }
  }
  const line = content.split(/\r?\n/).find(value => /^\s*@?wsl(?:\.exe)?\s/i.test(value));
  if (!line) return null;
  const match = line.match(/^\s*@?wsl(?:\.exe)?\s+(?:-d|--distribution)\s+"?([a-z0-9._-]+)"?(?:\s+(?:-u|--user)\s+([a-z_][a-z0-9_-]*))?(?:\s+--cd\s+"%LWD%")?\s+--exec\s+(\/[^\s"%]+)\s+%\*\s*$/i);
  if (!match) return null;
  const item = { distro: match[1], ...(match[2] ? { user: match[2] } : {}), executable: match[3] };
  try { validate([{ ...item, launchers: { [alias]: item.executable } }]); return item; } catch { return null; }
}

const portable = (value, user) => user && value.startsWith(`/home/${user}/`) ? '$HOME/' + value.slice(`/home/${user}/`.length) : value.replace(/^~\//, '$HOME/');
const sameRoute = (found, item, executable) => found && found.distro === item.distro && found.user === item.user && portable(found.executable, item.user) === portable(executable, item.user) && found.proxyEnv === item.proxyEnv;

function install(wsl, { exec = run, log = console.log, env = process.env, dryRun = false } = {}) {
  validate(wsl);
  if (!wsl.length) return;
  for (const item of wsl) proxyCheck(item, env);
  if (dryRun) { for (const item of wsl) log(`WSL ${item.distro}: ${Object.keys(item.launchers).join(', ')}`); return; }
  const installed = execute(exec, ['--list', '--quiet'], env).split(/\r?\n/).map(value => value.toLowerCase());
  for (const item of wsl) {
    if (!installed.includes(item.distro.toLowerCase())) {
      if (item.source) execute(exec, ['--import', item.distro, item.source.location, item.source.file], env);
      else execute(exec, ['--install', '--distribution', item.distro, '--no-launch'], env);
      installed.push(item.distro.toLowerCase());
    }
    // Verify every configured target before writing routes; never substitute a direct-network CLI.
    execute(exec, [...distroArgs(item), '--exec', '/bin/sh', '-c', `set -eu\n${Object.values(item.launchers).map(value => `test -x ${target(value)}`).join('\n')}`], env);
    for (const [alias, executable] of Object.entries(item.launchers)) {
      const file = path.join(bin(env), `${alias}.cmd`);
      const previous = fs.existsSync(file) && route(fs.readFileSync(file, 'utf8'), alias);
      if (previous && !previous.managed && sameRoute(previous, item, executable)) continue;
      if (fs.existsSync(file) && !previous?.managed) throw Error(`Refusing to overwrite existing launcher: ${alias}`);
      const shimFile = path.join(bin(env), `${alias}.wsl.cjs`);
      if (fs.existsSync(shimFile) && (!fs.lstatSync(shimFile).isFile() || !fs.readFileSync(shimFile, 'utf8').startsWith('// agent-kit-wsl\n'))) throw Error(`Refusing to overwrite existing launcher helper: ${alias}`);
      const wrapper = `.local/share/agent-kit/wsl/${alias}`;
      const content = script(item, executable);
      execute(exec, [...distroArgs(item), '--exec', '/bin/sh', '-c', 'set -eu\numask 077\nmkdir -p "$HOME/.local/share/agent-kit/wsl"\nf="$HOME/' + wrapper + '"\ntest ! -L "$f"\ntest ! -L "$f.bak"\nif test -e "$f"; then test -f "$f"; grep -qx "# agent-kit-wsl" "$f"; cp -p "$f" "$f.bak"; fi\ntmp=$(mktemp "$f.XXXXXX")\ntrap \'rm -f "$tmp"\' EXIT\ncat > "$tmp"\nchmod 700 "$tmp"\nmv "$tmp" "$f"'], env, content);
      const metadata = { distro: item.distro, ...(item.user ? { user: item.user } : {}), ...(item.proxyEnv ? { proxyEnv: item.proxyEnv } : {}), executable };
      const args = [...distroArgs(item), '--exec', '/bin/sh', '-c', `exec "$HOME/${wrapper}" "$@"`, 'agent-kit'];
      const shim = `// agent-kit-wsl\n'use strict';\nconst { spawnSync } = require('node:child_process');\nconst env = { ...process.env, WSL_UTF8: '1' };\n` + (item.proxyEnv ? `if (!env[${JSON.stringify(item.proxyEnv)}]) { console.error('Required proxy environment variable is missing'); process.exit(1); }\nenv.WSLENV = (env.WSLENV || '').split(':').filter(entry => entry && entry.split('/')[0] !== ${JSON.stringify(item.proxyEnv)}).concat(${JSON.stringify(item.proxyEnv + '/u')}).join(':');\n` : '') + `const result = spawnSync('wsl.exe', [...${JSON.stringify(args)}, ...process.argv.slice(2)], { env, stdio: 'inherit', windowsHide: true });\nif (result.error) { console.error('WSL launcher failed'); process.exit(1); }\nprocess.exit(result.status ?? 1);\n`;
      fs.mkdirSync(bin(env), { recursive: true });
      write(shimFile, shim);
      write(file, `@echo off\r\n${marker}${Buffer.from(JSON.stringify(metadata)).toString('base64')}\r\nnode "%~dp0${alias}.wsl.cjs" %*\r\nexit /b %errorlevel%\r\n`);
      log(`Installed WSL launcher ${alias} (${item.distro})`);
    }
  }
}

function doctor(wsl, { exec = run, env = process.env } = {}) {
  validate(wsl);
  const checks = [];
  for (const item of wsl) {
    try {
      proxyCheck(item, env);
      execute(exec, [...distroArgs(item), '--exec', '/bin/sh', '-c', `set -eu\n${Object.values(item.launchers).map(value => `test -x ${target(value)}`).join('\n')}`], env);
      checks.push({ name: `wsl:${item.distro}`, ok: true, detail: 'Configured Linux executables are available' });
    } catch { checks.push({ name: `wsl:${item.distro}`, ok: false, detail: 'Check the distro, user, executable paths and required proxy environment' }); }
    for (const [alias, executable] of Object.entries(item.launchers)) {
      let found;
      try { found = route(fs.readFileSync(path.join(bin(env), `${alias}.cmd`), 'utf8'), alias); } catch { /* Missing launcher is reported below. */ }
      let ok = Boolean(sameRoute(found, item, executable));
      if (ok && found.managed) {
        ok = fs.existsSync(path.join(bin(env), `${alias}.wsl.cjs`));
        try { execute(exec, [...distroArgs(item), '--exec', '/bin/sh', '-c', `test -x "$HOME/.local/share/agent-kit/wsl/${alias}"`], env); } catch { ok = false; }
      }
      checks.push({ name: `wsl:${alias}`, ok, detail: ok ? 'Windows launcher route matches the profile' : 'Windows launcher or managed Linux wrapper is missing or differs' });
    }
  }
  return checks;
}

function capture({ env = process.env } = {}) {
  const items = new Map();
  let files;
  try { files = fs.readdirSync(bin(env)); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  for (const file of files.sort()) {
    if (!/^[a-z][a-z0-9._-]*\.cmd$/.test(file)) continue;
    const alias = file.slice(0, -4), full = path.join(bin(env), file);
    if (!fs.lstatSync(full).isFile()) continue;
    const found = route(fs.readFileSync(full, 'utf8'), alias);
    if (!found) continue;
    const key = JSON.stringify([found.distro.toLowerCase(), found.user, found.proxyEnv]);
    const item = items.get(key) || { distro: found.distro, ...(found.user ? { user: found.user } : {}), ...(found.proxyEnv ? { proxyEnv: found.proxyEnv } : {}), launchers: {} };
    item.launchers[alias] = portable(found.executable, found.user);
    items.set(key, item);
  }
  return [...items.values()];
}

module.exports = { validate, install, doctor, capture };
