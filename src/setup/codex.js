'use strict';

const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { run } = require('../../scripts/codex/common');
const { pythonLocation } = require('./tools');

// tomllib validates the complete document; the scanner only locates editable statements.
const PARSER = String.raw`
import json, sys, tomllib
text = json.load(sys.stdin)
data = tomllib.loads(text)
records = []
start = 0
quote = None
depth = 0
escaped = False
comment = False
equal = None
trailing = None
section = []
i = 0
while i < len(text):
    c = text[i]
    if comment:
        if c == '\n': comment = False
    elif quote:
        if escaped: escaped = False
        elif c == '\\' and quote[0] == '"': escaped = True
        elif text.startswith(quote, i):
            i += len(quote) - 1
            quote = None
    elif c == '#':
        comment = True
        if depth == 0: trailing = i
    elif c in "\"'":
        quote = c * 3 if text.startswith(c * 3, i) else c
        i += len(quote) - 1
    elif c in '[{': depth += 1
    elif c in ']}': depth -= 1
    elif c == '=' and depth == 0 and equal is None: equal = i
    if (c == '\n' and not quote and depth == 0) or i == len(text) - 1:
        end = i + 1
        raw = text[start:end]
        clean = raw.strip()
        if clean and not clean.startswith('#'):
            if clean.startswith('['):
                if clean.startswith('[['):
                    section = None
                else:
                    obj = tomllib.loads(raw + '\n__agent_kit_marker__ = 1')
                    section = []
                    while '__agent_kit_marker__' not in obj:
                        key = next(iter(obj))
                        section.append(key)
                        obj = obj[key]
                records.append({'header': section, 'start': len(text[:start].encode('utf-16-le')) // 2, 'end': len(text[:end].encode('utf-16-le')) // 2})
            elif section is not None:
                # The key ends at the first unquoted '='; inline tables remain values.
                keytext = text[start:equal]
                keyobj = tomllib.loads(keytext + '= 0')
                path = []
                while isinstance(keyobj, dict):
                    key = next(iter(keyobj)); path.append(key); keyobj = keyobj[key]
                records.append({'path': section + path, 'start': len(text[:start].encode('utf-16-le')) // 2, 'end': len(text[:end].encode('utf-16-le')) // 2, 'key': keytext, 'comment': text[trailing:end].rstrip() if trailing is not None else ''})
        start = end
        equal = None
        trailing = None
    i += 1
print(json.dumps({'data': data, 'records': records}, default=str))
`;

const ROOTS = new Set(['model', 'model_reasoning_effort', 'plan_mode_reasoning_effort', 'model_reasoning_summary', 'approval_policy', 'approvals_reviewer', 'model_context_window', 'model_auto_compact_token_limit', 'service_tier', 'model_verbosity', 'web_search', 'sandbox_mode', 'features', 'tui', 'agents', 'mcp_servers']);
const SECRET = /token|secret|password|passwd|authorization|api[-_]?key|credential|headers?|auth/i;
const REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const key = value => JSON.stringify(value);
const pathKey = path => path.map(key).join('.');
const placeholder = name => '${' + name.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').toUpperCase().replace(/^[0-9]/, '_$&') + '}';

function parse(text, env = process.env) {
  if (typeof text !== 'string') throw new TypeError('Codex config must be TOML text');
  let executable;
  try { executable = pythonLocation(run, env); } catch { throw new Error('Python 3.11+ with tomllib is required for Codex setup'); }
  const result = spawnSync(executable, ['-c', PARSER], { input: JSON.stringify(text), encoding: 'utf8', env: { ...env, PYTHONUTF8: '1' }, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (!result.error && result.status === 0) return JSON.parse(result.stdout);
  // Do not echo parser diagnostics: the failing source line may contain credentials.
  throw new Error(result.error || /ModuleNotFoundError/.test(result.stderr || '')
    ? 'Python 3.11+ with tomllib is required for Codex setup'
    : 'Invalid or unsupported Codex TOML; configuration was not changed');
}

function safeServer(name, server, onSkip) {
  if (!object(server)) throw new TypeError('Invalid MCP server');
  if (typeof server.command === 'string' && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(server.command)
    && Array.isArray(server.args) && /^\/c$/i.test(server.args[0]) && /^(?:npx|uvx)(?:\.cmd)?$/i.test(server.args[1])) {
    server = { ...server, command: server.args[1].replace(/\.cmd$/i, ''), args: server.args.slice(2) };
  }
  const out = {};
  for (const field of ['command', 'url', 'enabled', 'env_vars', 'bearer_token_env_var']) {
    if (server[field] !== undefined) out[field] = structuredClone(server[field]);
  }
  for (const field of ['command', 'url', 'bearer_token_env_var']) {
    if (out[field] !== undefined && typeof out[field] !== 'string') throw new TypeError('Invalid MCP field');
  }
  if (out.enabled !== undefined && typeof out.enabled !== 'boolean') throw new TypeError('Invalid MCP enabled setting');
  if (out.env_vars !== undefined && (!Array.isArray(out.env_vars) || !out.env_vars.every(name => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))) throw new TypeError('Invalid MCP environment references');
  if (out.bearer_token_env_var !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(out.bearer_token_env_var)) throw new TypeError('Invalid MCP token environment reference');
  if (typeof out.command === 'string' && /(?:^|[\\/])(powershell|pwsh|cmd|bash|sh)(?:\.exe)?$/i.test(out.command)) {
    onSkip?.(name, 'shell command arguments can contain credentials');
    return null;
  }
  if (out.url !== undefined) {
    let url;
    try { url = new URL(out.url); } catch { throw new Error('Invalid MCP URL'); }
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Unsupported MCP URL protocol');
    url.username = ''; url.password = ''; url.hash = '';
    for (const parameter of [...url.searchParams.keys()]) url.searchParams.set(parameter, placeholder(name + '_' + parameter));
    out.url = decodeURI(url.toString()).replace(/%7B/gi, '{').replace(/%7D/gi, '}').replace(/%24/gi, '$');
  }
  if (server.args !== undefined) {
    if (!Array.isArray(server.args) || !server.args.every(arg => typeof arg === 'string')) throw new TypeError('Invalid MCP args');
    let credential = null;
    out.args = server.args.map(arg => {
      if (credential) { const result = REFERENCE.test(arg) ? arg : placeholder(name + '_' + credential); credential = null; return result; }
      if (/^--?/.test(arg) && SECRET.test(arg)) {
        const [flag, ...value] = arg.split('=');
        if (value.length) return flag + '=' + (REFERENCE.test(value.join('=')) ? value.join('=') : placeholder(name + '_' + flag));
        credential = arg; return arg;
      }
      if (SECRET.test(arg.split('=')[0]) && arg.includes('=')) return arg.split('=')[0] + '=' + placeholder(name + '_credential');
      if (/^(?:Bearer|Basic)\s+/i.test(arg)) return placeholder(name + '_authorization');
      if (/^(?:sk-|gh[pousr]_|github_pat_|eyJ)[A-Za-z0-9_-]{10,}/.test(arg)) return placeholder(name + '_credential');
      if (/https?:\/\//i.test(arg) && /[?@]/.test(arg)) return placeholder(name + '_argument');
      return arg;
    });
  }
  if (server.env !== undefined) {
    if (!object(server.env)) throw new TypeError('Invalid MCP environment');
    out.env = Object.fromEntries(Object.entries(server.env).map(([name, value]) => [name, typeof value === 'string' && REFERENCE.test(value) ? value : placeholder(name)]));
  }
  return out;
}

function capture(text, { onSkip, env } = {}) {
  const { data } = parse(text, env);
  const out = {};
  for (const [name, value] of Object.entries(data)) {
    if (!ROOTS.has(name)) continue;
    if (name !== 'mcp_servers') { out[name] = value; continue; }
    out.mcp_servers = {};
    for (const [serverName, server] of Object.entries(value)) {
      const safe = safeServer(serverName, server, onSkip);
      if (safe) Object.defineProperty(out.mcp_servers, serverName, { value: safe, enumerable: true, writable: true, configurable: true });
    }
  }
  return out;
}

function toml(value) {
  if (typeof value === 'string') return JSON.stringify(value).replace(/\\u0008/g, '\\b').replace(/\\u000c/g, '\\f');
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return String(value);
  if (Array.isArray(value)) return '[' + value.map(toml).join(', ') + ']';
  if (object(value)) return '{ ' + Object.entries(value).map(([name, item]) => key(name) + ' = ' + toml(item)).join(', ') + ' }';
  throw new TypeError('Portable Codex settings must contain TOML-compatible values');
}

function merge(text, settings, { env } = {}) {
  if (!object(settings) || Object.keys(settings).some(name => !ROOTS.has(name))) throw new TypeError('Unsupported portable Codex settings');
  for (const name of ['features', 'tui', 'agents', 'mcp_servers']) {
    if (Object.hasOwn(settings, name) && !object(settings[name])) throw new TypeError('Invalid portable Codex table');
  }
  toml(settings);
  const { data, records } = parse(text, env);
  const edits = [];
  const additions = new Map();
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const get = path => path.reduce((value, name) => object(value) && Object.hasOwn(value, name) ? value[name] : undefined, data);
  const visit = (value, path) => {
    const current = get(path);
    if (isDeepStrictEqual(current, value)) return;
    const assignment = records.find(record => record.path && record.path.length <= path.length && record.path.every((part, i) => part === path[i]));
    if (assignment) {
      if (assignment.path.length !== path.length) throw new Error('Cannot merge into an existing inline Codex table; configuration was not changed');
      if (object(value) !== object(current)) throw new Error('Conflicting Codex table; configuration was not changed');
      if (object(value) && object(current)) value = combine(current, value);
      const raw = text.slice(assignment.start, assignment.end);
      edits.push({ start: assignment.start, end: assignment.end, value: assignment.key + '= ' + toml(value) + (assignment.comment ? ' ' + assignment.comment : '') + (raw.endsWith('\n') ? newline : '') });
    } else if (object(value) && Object.keys(value).length) {
      if (current !== undefined && !object(current)) throw new Error('Conflicting Codex table; configuration was not changed');
      for (const [name, child] of Object.entries(value)) visit(child, [...path, name]);
    } else {
      const parent = path.slice(0, -1);
      const group = JSON.stringify(parent);
      if (!additions.has(group)) additions.set(group, []);
      additions.get(group).push(key(path.at(-1)) + ' = ' + toml(value) + newline);
    }
  };
  for (const [name, value] of Object.entries(settings)) visit(value, [name]);
  for (const [group, lines] of additions) {
    const parent = JSON.parse(group);
    const header = records.find(record => record.header && isDeepStrictEqual(record.header, parent));
    const nextHeader = records.find(record => record.header !== undefined && (!header || record.start > header.start));
    const at = parent.length === 0 ? (records.find(record => record.header !== undefined)?.start ?? text.length)
      : header ? (nextHeader?.start ?? text.length) : text.length;
    const prefix = parent.length && !header ? '[' + pathKey(parent) + ']' + newline : '';
    edits.push({ start: at, end: at, newTable: Boolean(prefix), value: (at > 0 && text[at - 1] !== '\n' ? newline : '') + prefix + lines.join('') });
  }
  // Insertions at the same offset appear in reverse order. Keep root keys above new tables.
  edits.sort((a, b) => b.start - a.start || Number(!!b.newTable) - Number(!!a.newTable));
  let result = text;
  for (const edit of edits) result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
  parse(result, env);
  return result;
}

function combine(current, incoming) {
  const out = structuredClone(current);
  for (const [name, value] of Object.entries(incoming)) {
    Object.defineProperty(out, name, { value: object(value) && object(out[name]) ? combine(out[name], value) : value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

module.exports = { capture, merge, safeServer };
