'use strict';
const path = require('node:path');
const os = require('node:os');
const { run, readManifest } = require('../../scripts/codex/common');

const COMMANDS = { claude: 'claude', codex: 'codex', antigravity: 'agy', kimi: 'kimi', opencode: 'opencode', git: 'git', uv: 'uv', rust: 'cargo', msvc: null, python: 'python3' };

function validate(ids) {
  if (!Array.isArray(ids)) throw new Error('tools must be an array');
  for (const id of ids) {
    if (typeof id !== 'string' || !Object.hasOwn(COMMANDS, id)) throw new Error(`Unknown tool: ${id}`);
  }
  return [...new Set(ids)];
}

// Newly installed executables must be visible before the terminal is restarted.
function toolEnv(env = process.env, platform = process.platform, exec = run) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const home = (platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME) || os.homedir();
  const local = env.LOCALAPPDATA || p.join(home, 'AppData', 'Local');
  const dirs = [p.join(home, '.local', 'bin'), p.join(home, '.opencode', 'bin'), p.join(env.CARGO_HOME || p.join(home, '.cargo'), 'bin')];
  if (platform === 'win32') dirs.push(p.join(local, 'agy', 'bin'), p.join(local, 'opencode', 'bin'), p.join(env.CODEX_HOME || p.join(home, '.codex'), 'bin'), p.join(env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd'));
  const key = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  const result = { ...env, [key]: [...dirs, env[key] || ''].join(platform === 'win32' ? ';' : ':') };
  if (exec) {
    try { result[key] = p.dirname(pythonLocation(exec, result)) + (platform === 'win32' ? ';' : ':') + result[key]; } catch { /* Python is optional unless selected. */ }
  }
  return result;
}

function pythonLocation(exec, env) {
  for (const command of ['python3', 'python']) {
    try {
      const location = exec(command, ['-c', 'import sys; sys.exit(1) if sys.version_info < (3, 11) else print(sys.executable)'], { env, encoding: 'utf8', timeout: 10000 });
      if (location?.trim()) return location.trim();
    } catch { /* Try the other interpreter name or a uv-managed installation. */ }
  }
  const location = exec('uv', ['python', 'find', '>=3.11'], { env, encoding: 'utf8', timeout: 10000 });
  if (!location?.trim()) throw new Error('Python 3.11+ not found');
  return location.trim();
}

function vswhere(env) {
  return path.win32.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
}

function locate(id, exec, env, platform) {
  if (id === 'msvc') {
    if (platform !== 'win32') throw new Error('MSVC is only available on Windows; it is not used inside WSL');
    const result = exec(vswhere(env), ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { env, encoding: 'utf8' });
    if (!result?.trim()) throw new Error('MSVC C++ Build Tools not found');
    return result.trim();
  }
  if (id === 'python') return pythonLocation(exec, env);
  const command = COMMANDS[id];
  return platform === 'win32'
    ? exec('where.exe', [command], { env, encoding: 'utf8' })
    : exec('sh', ['-c', 'command -v "$1"', 'agent-kit', command], { env, encoding: 'utf8' });
}

function doctor(ids, { exec = run, env = process.env, platform = process.platform } = {}) {
  env = toolEnv(env, platform, null);
  return validate(ids).map(name => {
    try {
      const location = locate(name, exec, env, platform);
      if (!location?.trim()) throw new Error('Executable not found');
      if (name === 'msvc' || name === 'python') return { name, ok: true, detail: location.trim() };
      const batch = platform === 'win32' && /\.(cmd|bat)$/im.test(location) && !/\.exe$/im.test(location);
      const version = batch
        ? exec('cmd.exe', ['/d', '/c', COMMANDS[name], '--version'], { env, encoding: 'utf8', timeout: 10000 })
        : exec(COMMANDS[name], ['--version'], { env, encoding: 'utf8', timeout: 10000 });
      if (name === 'rust') {
        try { exec('rustup', ['--version'], { env, timeout: 10000 }); }
        catch { exec('rustc', ['--version'], { env, timeout: 10000 }); }
      }
      return { name, ok: true, detail: version || location.trim() };
    } catch (error) { return { name, ok: false, detail: error.message }; }
  });
}

function capture({ exec = run, env = process.env, platform = process.platform } = {}) {
  env = toolEnv(env, platform, null);
  return Object.keys(COMMANDS).filter(id => {
    try { return Boolean(locate(id, exec, env, platform)?.trim()); } catch { return false; }
  });
}

function script(url, platform, extra = '') {
  return platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; & ([scriptblock]::Create((Invoke-RestMethod '${url}')))${extra}`]]
    : ['bash', ['-o', 'pipefail', '-c', `curl -fsSL '${url}' | bash${extra}`]];
}

const OPENCODE_WINDOWS = `$ErrorActionPreference='Stop';
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64-baseline' };
$parent = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath;
$tmp = Join-Path $parent ([guid]::NewGuid().ToString());
$dest = Join-Path $env:LOCALAPPDATA 'opencode\\bin';
try {
  New-Item -ItemType Directory -Path $tmp | Out-Null;
  Invoke-WebRequest -UseBasicParsing -Uri "https://opencode.ai/update/api/latest/cli/opencode/opencode-windows-$arch.zip" -OutFile (Join-Path $tmp 'opencode.zip');
  Expand-Archive -LiteralPath (Join-Path $tmp 'opencode.zip') -DestinationPath (Join-Path $tmp 'unpacked');
  $binary = @(Get-ChildItem -LiteralPath (Join-Path $tmp 'unpacked') -Recurse -Filter opencode.exe);
  if ($binary.Count -ne 1) { throw 'Expected one opencode.exe in the official archive' };
  New-Item -ItemType Directory -Path $dest -Force | Out-Null;
  Copy-Item -LiteralPath $binary[0].FullName -Destination (Join-Path $dest 'opencode.exe') -Force;
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User');
  if (@($userPath -split ';') -notcontains $dest) { [Environment]::SetEnvironmentVariable('Path', ($dest + ';' + $userPath), 'User') };
} finally {
  if (Test-Path -LiteralPath $tmp) {
    $resolved = (Resolve-Path -LiteralPath $tmp).ProviderPath;
    if ($resolved -ne $tmp -or (Split-Path -Parent $resolved) -ne $parent.TrimEnd('\\')) { throw 'Unexpected temporary directory' };
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
}`;

function install(ids, { exec = run, log = console.log, env = process.env, dryRun = false, platform = process.platform } = {}) {
  ids = validate(ids);
  if (!['win32', 'linux'].includes(platform)) throw new Error('Tool installation supports Windows and Linux (including WSL)');
  if (ids.includes('msvc') && platform !== 'win32') throw new Error('MSVC is only available on Windows; it is not used inside WSL');
  env = toolEnv(env, platform, null);
  if (ids.includes('python') && ids.includes('uv')) ids = ['uv', ...ids.filter(id => id !== 'uv')];
  const results = [];
  function invoke(name, command, args, extraEnv = {}) {
    log(`${dryRun ? 'Would install' : 'Installing'} ${name}: ${command}`);
    if (!dryRun) exec(command, args, { env: { ...env, ...extraEnv }, stdio: 'inherit' });
  }
  for (const name of ids) {
    let command, args, extraEnv;
    if (name === 'python') {
      if (!dryRun) {
        try {
          const location = pythonLocation(exec, env);
          results.push({ name, ok: true, detail: `Python 3.11+ already available: ${location}` });
          continue;
        } catch { /* Provision the missing interpreter through uv. */ }
      }
      if (!ids.includes('uv')) {
        let missing = dryRun;
        if (!dryRun) {
          try { missing = !locate('uv', exec, env, platform)?.trim(); } catch { missing = true; }
        }
        if (missing) invoke('uv', ...script(`https://astral.sh/uv/install.${platform === 'win32' ? 'ps1' : 'sh'}`, platform));
      }
      command = 'uv'; args = ['python', 'install', '3.11'];
    } else if (['claude', 'codex', 'antigravity', 'kimi', 'uv'].includes(name)) {
      const suffix = platform === 'win32' ? 'ps1' : 'sh';
      const urls = { claude: `https://claude.ai/install.${suffix}`, codex: `https://chatgpt.com/codex/install.${suffix}`, antigravity: `https://antigravity.google/cli/install.${suffix}`, kimi: `https://code.kimi.ai/kimi-code/install.${suffix}`, uv: `https://astral.sh/uv/install.${suffix}` };
      [command, args] = script(urls[name], platform);
      if (name === 'codex') {
        const version = readManifest().version;
        extraEnv = { CODEX_RELEASE: version, CODEX_NON_INTERACTIVE: '1' };
        if (platform === 'win32') [command, args] = script(urls[name], platform, ` -Release ${version}`);
      }
    } else if (platform === 'win32' && name === 'opencode') {
      command = 'powershell.exe'; args = ['-NoProfile', '-NonInteractive', '-Command', OPENCODE_WINDOWS];
    } else if (platform === 'win32') {
      command = 'winget.exe';
      args = ['install', '--exact', '--id', { git: 'Git.Git', rust: 'Rustlang.Rustup', msvc: 'Microsoft.VisualStudio.2022.BuildTools' }[name], '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'];
      if (name === 'msvc') args.push('--override', '--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended');
    } else if (name === 'opencode') {
      [command, args] = script('https://opencode.ai/v2/install', platform);
    } else if (name === 'rust') {
      [command, args] = script('https://sh.rustup.rs', platform, ' -s -- -y');
    } else if (name === 'git') {
      command = 'sh'; args = ['-c', `set -eu
if [ "$(id -u)" = 0 ]; then sudo() { "$@"; }; fi
if command -v apt-get >/dev/null; then sudo apt-get update; sudo apt-get install -y git
elif command -v dnf >/dev/null; then sudo dnf install -y git
elif command -v apk >/dev/null; then sudo apk add git
elif command -v pacman >/dev/null; then sudo pacman -S --needed --noconfirm git
else echo 'Install Git using your distribution package manager' >&2; exit 1; fi`];
    }
    invoke(name, command, args, extraEnv);
    if (name === 'python' && !dryRun) env = toolEnv(env, platform, exec);
    results.push({ name, ok: true, detail: dryRun ? 'Installation planned; not executed' : 'Installer completed; run doctor to verify availability' });
  }
  return results;
}

module.exports = { validate, install, doctor, capture, toolEnv, pythonLocation };
