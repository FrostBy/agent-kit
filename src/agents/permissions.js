'use strict';
const path = require('node:path');

// Broker permission policy for interactive/ACP agents: 'approve'/'deny' answers immediately, null defers to the orchestrator.
// workspace-write auto-approves in-cwd writes and ordinary commands; outside-cwd writes and network (without --network) defer.
// read-only auto-denies native writes; shell and MCP handling follows the resolved policy.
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
  if (bin === 'echo') return rest.every(arg => !/[;&|<>$`%!{}()^"'\\]/.test(arg));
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

const BENIGN_REDIRECT_RE = /(?:^|[\s;|(&])(?:2>\s*(?:\$null|\/dev\/null)|\*>\s*\$null|[12]>&[12])(?=$|[\s;|)&])/gi;
const MUTATING_COMMANDS = new Set([
  'rm', 'del', 'erase', 'rd', 'rmdir', 'mv', 'move', 'cp', 'copy', 'xcopy', 'robocopy',
  'mkdir', 'md', 'touch', 'tee', 'chmod', 'chown', 'chgrp', 'ln', 'mklink', 'truncate', 'dd',
  'icacls', 'attrib', 'install', 'patch',
  'remove-item', 'ri', 'move-item', 'mi', 'copy-item', 'cpi', 'new-item', 'ni', 'rename-item', 'rni',
  'set-content', 'sc', 'add-content', 'ac', 'clear-content', 'clc', 'out-file', 'tee-object',
  'set-item', 'si', 'set-itemproperty', 'sp', 'remove-itemproperty', 'rp',
  'sudo', 'su', 'runas', 'nsenter', 'reg', 'schtasks', 'net', 'netsh',
  'kill', 'pkill', 'killall', 'taskkill', 'stop-process', 'spps',
  'shutdown', 'restart-computer', 'setx', 'set-executionpolicy',
]);
const GIT_MUTATING_SUBCOMMANDS = new Set([
  'add', 'commit', 'push', 'pull', 'reset', 'checkout', 'switch', 'rebase', 'merge',
  'cherry-pick', 'revert', 'clean', 'restore', 'am', 'apply', 'init', 'clone', 'rm', 'mv',
  'gc', 'prune', 'repack', 'update-ref', 'symbolic-ref', 'filter-branch', 'filter-repo', 'submodule',
]);
const GIT_REMOTE_MUTATING = new Set(['add', 'remove', 'rm', 'rename', 'set-url', 'set-head', 'set-branches', 'prune']);
const GIT_CONFIG_READ_FLAGS = new Set(['--get', '--get-all', '--get-regexp', '-l', '--list', '--show-origin', '--show-scope']);
const GIT_CONFIG_WRITE_FLAGS = new Set(['--unset', '--unset-all', '--replace-all', '--add', '--remove-section', '--rename-section', '-e', '--edit']);
const GH_MUTATING_ACTIONS = {
  pr: new Set(['create', 'merge', 'close', 'reopen', 'edit', 'comment', 'review', 'ready', 'checkout', 'revert', 'update-branch']),
  issue: new Set(['create', 'close', 'reopen', 'edit', 'comment', 'delete', 'develop', 'pin', 'unpin', 'transfer', 'lock', 'unlock']),
  release: new Set(['create', 'delete', 'edit', 'upload', 'delete-asset', 'download']),
  repo: new Set(['create', 'delete', 'edit', 'fork', 'archive', 'unarchive', 'rename', 'clone', 'sync', 'deploy-key']),
  run: new Set(['cancel', 'rerun', 'delete', 'download']),
  workflow: new Set(['run', 'enable', 'disable']),
  secret: new Set(['set', 'delete', 'remove']),
  variable: new Set(['set', 'delete', 'remove']),
  auth: new Set(['login', 'logout', 'refresh', 'setup-git', 'switch']),
};
const PKG_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'uv', 'cargo', 'poetry', 'gem', 'composer', 'dotnet', 'nuget', 'choco', 'winget', 'scoop', 'brew', 'apt', 'apt-get']);
const PKG_MUTATING_ACTIONS = new Set(['install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade', 'publish', 'unpublish', 'link', 'unlink', 'init', 'create', 'prune', 'dedupe', 'patch', 'set', 'login', 'logout', 'token', 'deprecate', 'dist-tag', 'owner', 'access', 'version']);
const HTTP_CLIENTS = new Set(['curl', 'wget', 'iwr', 'invoke-webrequest', 'invoke-restmethod', 'irm']);
const HTTP_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'cmd', 'powershell', 'pwsh']);

function splitDenylistSegments(command) {
  const cleaned = command.replace(BENIGN_REDIRECT_RE, ' ');
  const segments = [];
  let seg = [], current = '', quote = null, active = false;
  const flushToken = () => { if (active) { seg.push(current); current = ''; active = false; } };
  const flushSeg = () => { flushToken(); if (seg.length) { segments.push(seg); seg = []; } };
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && (cleaned[i + 1] === '"' || cleaned[i + 1] === '\\')) current += cleaned[++i];
      else current += ch;
      continue;
    }
    if (ch === '>' && cleaned[i - 1] !== '-') return null;
    if (ch === '"' || ch === "'") { quote = ch; active = true; }
    else if (ch === ';' || ch === '|' || ch === '&' || ch === '\r' || ch === '\n' || ch === '{' || ch === '}' || ch === '(' || ch === ')') {
      flushSeg();
    } else if (ch === ' ' || ch === '\t') flushToken();
    else { current += ch; active = true; }
  }
  if (quote) return null;
  flushSeg();
  return segments;
}

function isMutatingGitArgs(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const flag = args[i];
    if (flag === '-C') {
      if (i + 1 >= args.length || !args[i + 1]) return true;
      i += 2;
    } else if (GIT_GLOBAL_NO_ARG.has(flag)) i++;
    else return true;
  }
  if (i >= args.length) return false;
  const sub = args[i].toLowerCase(), rest = args.slice(i + 1);
  if (rest.some(arg => GIT_UNSAFE_FLAGS.has(arg) || arg.startsWith('--output=') || arg.startsWith('--exec=') || arg.startsWith('--open-files-in-pager='))) return true;
  if (GIT_MUTATING_SUBCOMMANDS.has(sub)) return true;
  if (sub === 'stash') return rest.length === 0 || !['list', 'show'].includes(rest[0]);
  if (sub === 'remote') return rest.length > 0 && GIT_REMOTE_MUTATING.has(rest[0]);
  if (sub === 'worktree') return rest.length > 0 && rest[0] !== 'list';
  if (sub === 'config') {
    if (rest.some(arg => GIT_CONFIG_WRITE_FLAGS.has(arg))) return true;
    return !rest.some(arg => GIT_CONFIG_READ_FLAGS.has(arg));
  }
  if (sub === 'branch') return !isSafeGitArgs(args);
  if (sub === 'tag') return !isSafeGitArgs(args);
  return false;
}

function isMutatingGhArgs(args) {
  const [group, action] = args.map(a => a.toLowerCase());
  if (!group) return false;
  if (group === 'api') {
    for (let i = 1; i < args.length; i++) {
      const arg = args[i], lower = arg.toLowerCase();
      if (lower === '-f' || lower === '--field' || lower === '--raw-field' || lower === '--input'
        || lower.startsWith('--field=') || lower.startsWith('--raw-field=') || lower.startsWith('--input=')) return true;
      if ((arg === '-X' || lower === '--method') && i + 1 < args.length && HTTP_WRITE_METHODS.has(args[i + 1].toUpperCase())) return true;
      if (lower.startsWith('--method=') && HTTP_WRITE_METHODS.has(arg.slice(9).toUpperCase())) return true;
    }
    return false;
  }
  return Boolean(action && GH_MUTATING_ACTIONS[group]?.has(action));
}

function isMutatingSegment(tokens) {
  if (!tokens.length) return false;
  const rawBin = tokens[0];
  const bin = path.basename(rawBin).toLowerCase().replace(/\.exe$/, '');
  const rest = tokens.slice(1);
  if (MUTATING_COMMANDS.has(bin)) return true;
  if (SHELL_WRAPPERS.has(bin)) return true;
  if (bin === 'git') return isMutatingGitArgs(rest);
  if (bin === 'gh') return isMutatingGhArgs(rest);
  if (bin === 'rg') return rest.some(arg => arg === '--pre' || arg.startsWith('--pre=') || arg === '--pre-glob' || arg.startsWith('--pre-glob='));
  if (bin === 'sort') return rest.some(arg => arg === '-o' || arg === '--output' || arg.startsWith('--output=') || arg === '--compress-program' || arg.startsWith('--compress-program='));
  if (bin === 'sed' || bin === 'perl') return rest.some(arg => arg === '-i' || arg.startsWith('-i') || arg === '--in-place' || arg.startsWith('--in-place='));
  if (PKG_MANAGERS.has(bin)) {
    const action = rest.find(arg => !arg.startsWith('-'))?.toLowerCase();
    return Boolean(action && PKG_MUTATING_ACTIONS.has(action));
  }
  if (HTTP_CLIENTS.has(bin)) {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i], lower = arg.toLowerCase();
      if (arg === '-o' || arg === '-O' || lower === '--output' || lower.startsWith('--output=') || lower === '--remote-name'
        || lower === '-outfile' || lower === '-body' || arg === '-d' || lower.startsWith('--data')
        || arg === '-F' || lower === '--form' || arg === '-T' || lower === '--upload-file') return true;
      if ((arg === '-X' || lower === '--request' || lower === '-method') && i + 1 < rest.length && HTTP_WRITE_METHODS.has(rest[i + 1].toUpperCase())) return true;
      if (lower.startsWith('--request=') && HTTP_WRITE_METHODS.has(arg.slice(10).toUpperCase())) return true;
    }
    return false;
  }
  return false;
}

function isMutatingShellCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return true;
  const segments = splitDenylistSegments(command);
  if (!segments || !segments.length) return true;
  return segments.some(isMutatingSegment);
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

function interactiveSandboxDecision(agent, entry, { sandbox, cwd, network, mode, wslDistro,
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
      if (readOnlyShell === 'denylist' && !isMutatingShellCommand(command)) return 'approve';
      if (readOnlyShell !== 'off' && isSafeReadOnlyCommand(command)) return 'approve';
      if (sandbox === 'read-only' && readOnlyShell === 'non-network'
        && !NETWORK_COMMAND.test(command) && !ANTIGRAVITY_NETWORK_COMMAND.test(command)) return 'approve';
    }
  }
  if (agent === 'antigravity' && readOnlyShell === 'denylist'
    && (p.toolCall?.kind === 'fetch' || name === 'search_web' || name === 'read_url')
    && canApprove(p.options)) {
    return 'approve';
  }
  if (!['read-only', 'workspace-write'].includes(sandbox)) return null;
  const paths = wslDistro ? path.posix : path;
  const inside = file => {
    const relative = paths.relative(cwd, paths.resolve(cwd, file));
    return relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative);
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
          if (name) files.push(paths.isAbsolute(name) ? name : paths.resolve(cwd, name));
        }
      }
    }
  }
  if (sandbox === 'read-only') return write ? 'deny' : null;
  if (write) return files.length > 0 && files.every(inside) ? 'approve' : null;
  if (net) return network ? 'approve' : null;
  return 'approve';
}

module.exports = { interactiveSandboxDecision, isSafeReadOnlyCommand, isMutatingShellCommand };
