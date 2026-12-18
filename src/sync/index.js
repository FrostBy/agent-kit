'use strict';
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { AsyncLocalStorage } = require('node:async_hooks');
const { slug, registrations } = require('./activation');
const context = require('./context');
const names = require('./names');
const { humanClaude, userText, cleanText } = require('./messages');
const { claudeShell, codexShells, summary: shellSummary } = require('./user-shell');
const { claudeCalls } = require('./tool-mapping');
const { toolSummary } = require('./tool-summary');
const delivery = require('./delivery');
const { acquire } = require('./lease');
const processCache = require('./process-cache');
const { version } = require('./versions');
const { createCodexMirror } = require('./codex-mirror');
const { plain } = require('../agents/codex-path');
const antigravity = require('./antigravity');
const MARK = '[session-sync:v2:';
const ELIGIBILITY_VERSION = 2;
const digest = x => createHash('sha256').update(x).digest('hex');
const clients = ['claude', 'codex', 'antigravity'];
const originOf = pair => clients.find(client => pair[client] && !pair[client].mirror);
function incoming(pair, target, source) {
  const endpoint = pair[target];
  if (target !== 'antigravity' && source !== 'antigravity') return endpoint;
  endpoint.incoming ||= {};
  return endpoint.incoming[source] ||= { pending: [] };
}
async function incomingText(pair, kind, peers, journal, budget, options = {}) {
  const streams = peers.map(peer => incoming(pair, kind, peer)).filter(endpoint => endpoint.snapshot || endpoint.pending.length);
  const blocks = [];
  const limit = kind === 'claude' ? budget : Math.min(budget, delivery.LIMITS[kind]);
  const share = streams.length > 1 ? Math.floor((limit - 2) / streams.length) : budget;
  for (const stream of streams) {
    const block = await delivery.output(kind, stream, journal, share, context);
    if (block) blocks.push(block);
  }
  return kind === 'claude' ? claudeHandoff(blocks, path.dirname(journal), options) : blocks.join('\n\n');
}

async function claudeHandoff(blocks, stateDir, options) {
  const text = blocks.join('\n\n');
  if (text.length <= 10000) return text;
  // Claude's own spill file can be refused when projects/<slug> is a symlink.
  const file = path.join(await confined(stateDir), 'handoff-' + digest(text) + '.txt');
  try { await fs.writeFile(file, text, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST' || !(await fs.lstat(file)).isFile() || await fs.readFile(file, 'utf8') !== text) throw error;
  }
  options.onClaudeFile?.(file);
  // Every source needs its own acknowledgement even when they share one file.
  const marks = blocks.map(block => block.split('\n', 1)[0]).join('\n');
  const header = marks + '\nRead the complete paired-session context before answering. Use successive Read offsets until EOF. File:\n' + file + '\n';
  const size = Math.floor((9800 - header.length) / blocks.length) - 6;
  if (size < 128) throw Error('Sync handoff path exceeds Claude hook limit');
  return header + blocks.map(block => {
    const body = block.slice(block.indexOf('\n') + 1);
    if (body.length <= size) return body;
    const head = body.slice(0, Math.min(1600, Math.floor(size / 2))).replace(/[\uD800-\uDBFF]$/, '');
    return head + '\n…\n' + body.slice(head.length - size).replace(/^[\uDC00-\uDFFF]/, '');
  }).join('\n\n');
}
const same = (a, b) => { const norm = x => process.platform === 'win32' ? path.resolve(x).toLowerCase() : path.resolve(x); return norm(a) === norm(b); };
const within = (root, child) => { const rel = path.relative(root, child); return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
const jsonl = rows => rows.map(JSON.stringify).join('\n') + '\n';
const scope = new AsyncLocalStorage();

async function canonical(file) {
  let parent = path.resolve(file), tail = [];
  for (;;) {
    try { parent = await fs.realpath(parent); break; }
    catch (e) { if (e.code !== 'ENOENT') throw e; tail.unshift(path.basename(parent)); parent = path.dirname(parent); }
  }
  return path.join(parent, ...tail);
}

// 8.3 short names and the \\?\ prefix differ textually from canonical paths; compare resolved paths.
async function samePath(a, b) {
  if (same(a, b)) return true;
  const plain = p => p.replace(/^\\\\\?\\/, '');
  return same(await canonical(plain(a)), await canonical(plain(b)));
}

async function claudeProject(input, config) {
  const [root, transcript] = await Promise.all([canonical(config.claudeProjectsDir), canonical(input.transcript_path)]);
  if (!within(root, transcript)) return config.cwd;
  const [project, file, ...rest] = path.relative(root, transcript).split(path.sep);
  if (rest.length || file !== `${input.session_id}.jsonl`) return config.cwd;
  // Claude keeps the transcript in the launch project even when a tool changes cwd.
  for (let dir = config.cwd; ; dir = path.dirname(dir)) {
    const name = slug(dir);
    if (process.platform === 'win32' ? name.toLowerCase() === project.toLowerCase() : name === project) return dir;
    if (path.dirname(dir) === dir) return config.cwd;
  }
}

async function sharedClaudeMirrorConfig(input, config) {
  const projects = await canonical(config.claudeProjectsDir);
  if (same(projects, config.claudeProjectsDir) || path.basename(projects).toLowerCase() !== 'projects') return config;
  const transcript = await canonical(input.transcript_path);
  if (!within(projects, transcript)) return config;
  const local = await readJson(path.join(config.stateDir, 'pairs.json'));
  if (local && (local.version !== 3 || !Array.isArray(local.pairs)
    || local.pairs.some(pair => pair.claude === input.session_id))) return config;

  let marker;
  try { for await (const row of rows(transcript)) { marker = row; break; } }
  catch (error) { if (error.code === 'ENOENT') return config; throw error; }
  if (marker?.type !== 'session-sync-mirror' || marker.sessionId !== input.session_id
    || typeof marker.pairId !== 'string' || !/^[\w-]+$/.test(marker.pairId)) return config;

  // Profiles sharing Claude's projects can resume a mirror owned by the physical projects directory.
  const stateDir = path.join(path.dirname(projects), 'agent-kit', 'sync', path.basename(config.stateDir));
  const registry = await readJson(path.join(stateDir, 'pairs.json'));
  if (registry?.version !== 3 || !Array.isArray(registry.pairs)) return config;
  const mapping = registry.pairs.find(pair => pair.id === marker.pairId && pair.claude === marker.sessionId);
  if (!mapping) return config;
  const pair = await readJson(path.join(stateDir, `${mapping.id}.json`));
  if (pair?.id !== mapping.id || pair.claude?.mirror !== true || !originOf(pair)
    || clients.some(client => pair[client]?.id && pair[client].id !== mapping[client])
    || !pair.claude.file || !pair.claude.cwd || !await samePath(pair.claude.file, transcript)
    || !await samePath(pair.claude.cwd, config.cwd)) return config;
  return { ...config, stateDir };
}

async function withConfig(config, fn) {
  
  for (const key of ['cwd', 'stateDir', 'claudeProjectsDir', 'codexSessionsDir', 'codexHome']) {
    if (!config[key] || !path.isAbsolute(config[key])) throw Error(`Real config requires absolute ${key}`);
  }
  if (!same(config.codexSessionsDir, path.join(config.codexHome, 'sessions'))) throw Error('Invalid Codex sessions directory');
  const roots = await Promise.all([config.stateDir, config.claudeProjectsDir, config.codexSessionsDir, path.join(config.codexHome, 'archived_sessions')].map(canonical));
  const index = await canonical(path.join(config.codexHome, 'session_index.jsonl'));
  return scope.run({ roots, index }, fn);
}

async function confined(file) {
  const real = scope.getStore();
  if (real) {
    const resolved = await canonical(file);
    if (same(resolved, real.index) || real.roots.some(root => {
      const relative = path.relative(root, resolved);
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    })) return resolved;
    throw Error(`Real mode refuses path outside configured directories: ${file}`);
  }
  throw Error('Writes require an explicit sync configuration');
}

async function write(file, text, exclusive = false) {
  file = await confined(file);
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (exclusive) return fs.writeFile(file, text, { flag: 'wx', mode: 0o600 });
  if (scope.getStore()) {
    // Real transcripts are created exclusively; existing sessions only receive hook context.
    if (file.endsWith('.jsonl') && !same(file, scope.getStore().index)) throw Error('Refusing to rewrite an existing session');
    try { await fs.copyFile(file, `${file}.bak-session-sync`, 1); }
    catch (e) { if (!['ENOENT', 'EEXIST'].includes(e.code)) throw e; }
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, text, { flag: 'wx' });
  try { await fs.rename(temporary, file); }
  finally { await fs.rm(temporary, { force: true }); }
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}

async function* completeLines(stream) {
  let fragments = [];
  for await (const chunk of stream) {
    let start = 0, end;
    while ((end = chunk.indexOf(10, start)) !== -1) {
      fragments.push(chunk.subarray(start, end));
      const line = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
      fragments = [];
      yield line;
      start = end + 1;
    }
    // A writer may still be flushing its last record; never consume a partial line.
    if (start < chunk.length) fragments.push(chunk.subarray(start));
  }
}

async function* rows(file) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const line of completeLines(createReadStream(file))) {
    const text = decoder.decode(line);
    if (text) yield JSON.parse(text);
  }
}

function textBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(b => ['text', 'input_text', 'output_text'].includes(b.type) ? b.text : '').filter(Boolean).join('\n');
}

function extract(kind, records, sessionId, context = {}) {
  if (kind === 'codex' && records.some(r => r.type === 'event_msg' && r.payload?.type === 'thread_rolled_back')) {
    throw Error('Codex rollback requires reconciliation; refusing to export reverted turns');
  }
  const result = [], calls = new Map(context.calls || []);
  const push = (id, role, text, compact = false, codexCompact = false) => {
    if (!text || (!compact && text.includes(MARK))) return;
    result.push({ key: digest(`${kind}:${sessionId}:${id}:${text}`), origin: kind, role, text, ...(context.model ? { model: context.model } : {}),
      ...(compact ? { compact: true } : {}), ...(codexCompact ? { codexCompact: true } : {}) });
  };
  const pushTool = (id, text, name, input, output, details = {}) => {
    const before = result.length; push(id, 'assistant', text);
    if (result.length === before) return;
    if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { input }; } }
    result.at(-1).tool = { name: String(name).replace(/[^a-zA-Z0-9_-]/g, '_'), input: input && typeof input === 'object' ? input : { input }, output, ...details };
  };
  const pushShell = (id, shell) => {
    const before = result.length; push(`user-shell:${id}`, 'user', shellSummary(shell));
    if (result.length > before) result.at(-1).shell = shell;
  };
  for (const [localIndex, r] of records.entries()) {
    if (kind === 'claude' && r.session_sync_key) continue;
    if (r.message?.model) context.model = r.message.model;
    if ((r.type === 'turn_context' || r.type === 'session_meta') && r.payload?.model) context.model = r.payload.model;
    const index = (context.ordinal || 0) + localIndex;
    if (kind === 'antigravity') {
      if (typeof r.model === 'string') context.model = r.model;
      const message = antigravity.messages(r);
      if (message && !(r.step_index <= (context.seedThrough ?? 0) && message.role === 'user' && message.text === context.seedTitle)) {
        push(`${r.step_index ?? index}:${r.created_at || ''}`, message.role, message.text);
      }
      continue;
    }
    const compact = kind === 'codex' && (r.type === 'compacted' || (r.type === 'response_item' && r.payload?.type === 'compacted'));
    if (compact) {
      const p = r.payload || r;
      const history = p.replacement_history;
      if (!Array.isArray(history)) throw Error('Compaction missing replacement_history');
      const visible = history.filter(item => item.type === 'message' && ['user', 'assistant'].includes(item.role))
        .map(item => ({ role: item.role, text: item.role === 'user' ? userText('codex', {}, item) : textBlocks(item.content) })).filter(item => item.text);
      const summary = typeof p.message === 'string' ? cleanText('codex', p.message) : '';
      const first = summary ? { role: 'user', text: summary } : visible.shift();
      calls.clear();
      delete context.userShell;
      const compactId = p.id ?? index;
      push(compactId, first?.role || 'user', first?.text || '[Compacted context: no visible summary.]', true, true);
      for (const [n, item] of visible.entries()) push(`${compactId}:replacement:${n}`, item.role, item.text, false, true);
      continue;
    }
    if (kind === 'claude') {
      if (!r.isSidechain && r.type === 'system' && r.subtype === 'compact_boundary') {
        calls.clear(); delete context.userShell; push(r.uuid ?? index, 'user', '[Compacted context: summary pending.]', true); continue;
      }
      if (!r.isSidechain && r.isCompactSummary) {
        calls.clear(); delete context.userShell; push(r.uuid ?? index, 'user', cleanText('claude', textBlocks(r.message?.content)), true); continue;
      }
      if (r.isSidechain || r.isMeta || r.isCompactSummary || r.type === 'attachment' || !r.message) continue;
      const p = r.message;
      if (!['user', 'assistant'].includes(p.role)) continue;
      if (p.role === 'user' && !humanClaude(r)) continue;
      if (p.role === 'user') {
        const shell = claudeShell(r, textBlocks(p.content), context, index);
        if (shell?.handled) { if (shell.shell) pushShell(shell.id, shell.shell); continue; }
        if (userText('claude', r, p)) delete context.userShell;
      }
      const blocks = Array.isArray(p.content) ? p.content : [];
      push(r.uuid ?? index, p.role, p.role === 'user' ? userText('claude', r, p) : textBlocks(p.content));
      for (const [n, b] of blocks.entries()) {
        if (b.type === 'tool_use') calls.set(b.id, { id: `${r.uuid}:${n}`, name: b.name, input: b.input, timestamp: r.timestamp });
        if (b.type === 'tool_result') {
          const call = calls.get(b.tool_use_id);
          if (!call) continue;
          const info = r.toolUseResult || {}, elapsed = Date.parse(r.timestamp) - Date.parse(call.timestamp);
          const duration = info.durationMs ?? info.duration_ms ?? (Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined);
          pushTool(`${call.id}:tool`, `[claude tool ${call.name}]\n${JSON.stringify(call.input)}\nResult:\n${textBlocks(b.content)}`, call.name, call.input, textBlocks(b.content), {
            isError: b.is_error === true, ...(Number.isInteger(info.exitCode ?? info.exit_code) ? { exitCode: info.exitCode ?? info.exit_code } : {}),
            ...(Number.isFinite(duration) ? { durationMs: duration } : {}),
          });
          calls.delete(b.tool_use_id);
        }
      }
    } else {
      if (r.type !== 'response_item') continue;
      const p = r.payload, id = p.id ?? r.ordinal ?? index;
      if (['web_search_call', 'image_generation_call'].includes(p.type) && p.status === 'completed') {
        const name = p.type === 'web_search_call' ? 'web_search' : 'image_generation_call';
        pushTool(`${id}:tool`, `[codex tool ${name}]\nCompleted operation.`, name, { action: p.action }, 'Completed operation.');
        continue;
      }
      if (p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
        if (p.role === 'user') for (const { index, shell } of codexShells(p)) pushShell(`${id}:${index}`, shell);
        push(id, p.role, p.role === 'user' ? userText('codex', r, p) : textBlocks(p.content));
      }
      if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(p.type)) calls.set(p.call_id ?? p.id, { id, payload: p });
      if (['function_call_output', 'custom_tool_call_output', 'local_shell_call_output'].includes(p.type)) {
        const call = calls.get(p.call_id);
        if (!call) continue;
        const c = call.payload;
        const output = typeof p.output === 'string' ? p.output : JSON.stringify(p.output);
        const exit = output?.match(/Process exited with code (-?\d+)/), duration = output?.match(/Wall time:\s*([\d.]+) seconds/);
        const failedPatch = c.name === 'apply_patch' && /^(?:Error:|Failed to|apply_patch.*failed|Invalid patch)/i.test(output || '');
        pushTool(`${call.id}:tool`, `[codex tool ${c.name ?? c.type}]\n${c.arguments ?? c.input ?? JSON.stringify(c.action)}\nResult:\n${output}`, c.name ?? c.type, c.arguments ?? c.input ?? c.action, output, {
          ...(exit ? { exitCode: Number(exit[1]), isError: Number(exit[1]) !== 0 } : {}),
          ...(failedPatch || p.is_error || p.output?.success === false ? { isError: true } : {}),
          ...(duration ? { durationMs: Number(duration[1]) * 1000 } : {}), isIncomplete: /Process running with session ID/i.test(output || ''),
        });
        calls.delete(p.call_id);
      }
    }
  }
  context.calls = [...calls]; context.ordinal = (context.ordinal || 0) + records.length;
  return result;
}

function encode(kind, endpoint, entries) {
  let parentUuid = null;
  let importedTodos = [];
  const timestamp = new Date().toISOString();
  if (kind === 'claude') entries = entries.flatMap(entry => {
    if (entry.shell) return [
      { ...entry, role: 'user', rawContent: `<bash-input>${entry.shell.command}</bash-input>` },
      { ...entry, role: 'user', rawContent: `<bash-stdout>${entry.shell.stdout}</bash-stdout><bash-stderr>${entry.shell.stderr}</bash-stderr>` },
    ];
    if (!entry.tool) return [entry];
    const calls = claudeCalls(entry.tool);
    if (!calls) return [{ ...entry, role: 'assistant', text: toolSummary(entry.tool) }];
    return calls.flatMap((call, n) => {
      const id = `toolu_sync_${entry.key.slice(0, 24)}_${n}`;
      const output = (entry.tool.output || '').split(/(?:^|\n)Final output:\r?\n/).at(-1);
      const toolUseResult = call.name === 'TodoWrite' ? { oldTodos: importedTodos, newTodos: call.input.todos }
        : call.name === 'Bash' ? { stdout: entry.tool.isError ? '' : output, stderr: entry.tool.isError ? output : '', interrupted: false, isImage: false }
        : call.name === 'Edit' ? { filePath: call.input.file_path, oldString: call.input.old_string, newString: call.input.new_string,
          originalFile: call.input.old_string, userModified: false, replaceAll: false, importedFragment: true,
          structuredPatch: [{ oldStart: 1, oldLines: call.input.old_string.split('\n').length, newStart: 1, newLines: call.input.new_string.split('\n').length,
            lines: [...call.input.old_string.split('\n').map(line => '-' + line), ...call.input.new_string.split('\n').map(line => '+' + line)] }] } : undefined;
      if (call.name === 'TodoWrite') importedTodos = call.input.todos;
      return [{ ...entry, role: 'assistant', blocks: [{ type: 'tool_use', id, name: call.name, input: call.input }] },
        { ...entry, role: 'user', toolUseResult, blocks: [{ type: 'tool_result', tool_use_id: id, content: output,
          ...(entry.tool.isError ? { is_error: true } : {}) }] }];
    });
  });
  return entries.map((e, index) => {
    const text = `${MARK}${e.key}]\n${e.text}`;
    if (kind === 'claude') {
      const uuid = randomUUID(), row = { type: e.role, uuid, parentUuid, sessionId: endpoint.id, isSidechain: false, session_sync_key: e.key,
        cwd: endpoint.cwd, version: endpoint.version, timestamp,
        ...(e.toolUseResult ? { toolUseResult: e.toolUseResult } : {}),
        message: e.role === 'user' ? { role: 'user', content: e.rawContent ?? e.blocks ?? text } : {
          id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: e.model || endpoint.model || 'unknown', content: e.blocks || [{ type: 'text', text }],
          stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 }
        } };
      parentUuid = uuid;
      return row;
    }
    return { timestamp, type: 'response_item', payload: { type: 'message', id: `msg_${randomUUID()}`,
      role: e.role, ...(e.role === 'assistant' ? { phase: 'final_answer' } : {}),
      content: [{ type: e.role === 'user' ? 'input_text' : 'output_text', text }] } };
  });
}

async function createMirror(pair, kind, config, events, options) {
  const origin = originOf(pair), source = pair[origin];
  const endpoint = pair[kind], title = names.title(source, origin);
  endpoint.cwd = await canonical(config.cwd);
  if (kind === 'codex') {
    await createCodexMirror(endpoint, title, events, config, {
      env: options.env || process.env, connect: options.connectCodex || config.connectCodex,
      checkpoint: options.checkpoint, confined, deadline: options.deadline, cutoff: pair.archiveSize, compactKey: source.active?.compactKey ?? null,
    });
    endpoint.appliedTitle = title;
    return;
  }
  if (kind === 'antigravity') {
    if (!Object.hasOwn(endpoint, 'seedContext')) {
      endpoint.seedTitle = title;
      endpoint.seedContext = await options.seedText();
      await options.checkpoint();
    }
    const seedPresent = async () => {
      const brain = path.join(config.antigravityHome, 'brain');
      const realBrain = await canonical(brain);
      const expected = antigravity.seedMessages(endpoint.seedContext).map(antigravity.normalizeSeed);
      const legacy = antigravity.normalizeSeed(`${antigravity.seedMark}\n${endpoint.seedContext}`);
      let found = false;
      for (const file of antigravity.transcriptPaths(config.antigravityHome, endpoint.id)) {
        const transcript = await canonical(file);
        if (!same(transcript, path.join(realBrain, path.relative(brain, file)))) throw Error('Antigravity seed transcript path changed');
        try {
          let index = 0;
          for await (const row of rows(transcript)) if (antigravity.acknowledgements([row]).has('seed')) {
            found = true;
            const message = antigravity.normalizeSeed(antigravity.seedMessage(row.content));
            if (message === legacy
              || (message === expected[index] && ++index === expected.length)) {
              endpoint.seedThrough = row.step_index;
              return true;
            }
          }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (found) throw Error('Antigravity saved incomplete mirror context');
      return false;
    };
    await antigravity.createMirror(endpoint, config, { ...options, seedPresent });
    delete endpoint.seedContext;
    endpoint.seeded = true;
    return;
  }
  const found = await version(kind, config, pair, options);
  if (typeof found === 'object') { found.cache[kind] = { value: found.value, at: Date.now() }; await write(found.file, JSON.stringify(found.cache)); }
  endpoint.version = typeof found === 'string' ? found : found.value;
  endpoint.model = source.extraction?.model || 'unknown';
  const seed = encode(kind, endpoint, events);
  {
    if (!seed.some(row => row.type === 'user' && (typeof row.message.content === 'string'
      || row.message.content.some(block => block.type === 'text')))) {
      const first = encode(kind, endpoint, [{ role: 'user', key: 'seed', text: title }])[0];
      if (seed.length) seed[0].parentUuid = first.uuid;
      seed.unshift(first);
    }
    // Give prompt-only origins a completed assistant leaf before exposing them in resume.
    if (!seed.length || seed.at(-1).type !== 'assistant') {
      const text = events.length ? 'Paired conversation imported. Ready to continue.' : 'Waiting for the first messages from the paired session.';
      const tail = encode(kind, endpoint, [{ role: 'assistant', key: 'seed', text }])[0];
      tail.parentUuid = seed.at(-1)?.uuid ?? null;
      seed.push(tail);
    }
    await write(endpoint.file, jsonl([
      { type: 'session-sync-mirror', sessionId: endpoint.id, pairId: pair.id }, ...seed,
      { type: 'custom-title', sessionId: endpoint.id, customTitle: title }
    ]), true);
  }
  endpoint.seeded = true;
  endpoint.appliedTitle = title;
}

function newMirror(kind, config) {
  const endpoint = { cwd: config.cwd, mirror: true, seeded: false, pending: [] };
  if (kind === 'antigravity') return { ...endpoint, id: null };
  const id = randomUUID(), day = new Date().toISOString().slice(0, 10);
  const file = kind === 'claude' ? path.join(config.claudeProjectsDir, slug(config.cwd), `${id}.jsonl`)
    : path.join(config.codexSessionsDir, ...day.split('-'), `rollout-${day}T00-00-00-${id}.jsonl`);
  return { ...endpoint, id, file };
}

async function lock(root, fn) {
  await confined(path.join(root, 'lock'));
  const release = acquire(root);
  if (!release) return null;
  try { return await fn(); } finally { release(); }
}

// Build per-cwd roots without touching user configuration.
function configuration(cwd, env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const claudeHome = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
  const codexHome = path.resolve(env.CODEX_HOME || path.join(home, '.codex'));
  cwd = path.resolve(process.platform === 'win32' ? plain(cwd) : cwd);
  const identity = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
  const contextTokens = Number(env.SESSION_SYNC_CONTEXT_TOKENS || 50000);
  return { cwd, claudeHome, codexHome, contextTokens, claudeProjectsDir: path.join(claudeHome, 'projects'),
    antigravityHome: path.join(home, '.gemini', 'antigravity-cli'),
    codexSessionsDir: path.join(codexHome, 'sessions'), stateDir: path.join(claudeHome, 'agent-kit', 'sync', digest(identity)) };
}

async function profileConfig(cwd, env) {
  const config = configuration(cwd, env);
  if (env.CLAUDE_CONFIG_DIR) return config;
  const profiles = await readJson(path.join(config.codexHome, 'agent-kit', 'sync-profiles.json'), {});
  const profile = Object.entries(profiles).find(([project]) => same(plain(project), config.cwd))?.[1];
  if (profile === undefined) return config;
  if (typeof profile !== 'string' || !path.isAbsolute(profile)) throw Error('Sync profile must be an absolute Claude config directory');
  return configuration(config.cwd, { ...env, CLAUDE_CONFIG_DIR: profile });
}

async function seedHook(input, env) {
  if (input?.hook_event_name !== 'PreInvocation') return null;
  const output = { terminationBehavior: 'terminate' };
  if (input.session_id !== env.SESSION_SYNC_ANTIGRAVITY_SEED) return output;
  const stateDir = env.SESSION_SYNC_SEED_STATE_DIR, cwd = env.SESSION_SYNC_SEED_CWD;
  if (!path.isAbsolute(stateDir || '') || !path.isAbsolute(cwd || '') || !await samePath(input.launch_cwd, cwd)) return output;
  const config = await profileConfig(cwd, env);
  const projects = await canonical(config.claudeProjectsDir);
  const sharedState = path.join(path.dirname(projects), 'agent-kit', 'sync', path.basename(config.stateDir));
  if (!await samePath(stateDir, config.stateDir) && (path.basename(projects).toLowerCase() !== 'projects' || !await samePath(stateDir, sharedState))) return output;
  config.stateDir = stateDir;
  return withConfig(config, async () => {
    const registry = await readJson(await confined(path.join(config.stateDir, 'pairs.json')));
    const entry = Array.isArray(registry?.pairs) && registry.pairs.find(pair => pair.antigravity === input.session_id);
    if (!/^[\w-]+$/.test(entry?.id || '')) return output;
    const pair = await readJson(await confined(path.join(config.stateDir, `${entry.id}.json`)));
    const endpoint = pair?.antigravity;
    if (endpoint?.id === input.session_id && endpoint.mirror && !endpoint.seeded && typeof endpoint.seedContext === 'string') {
      output.injectSteps = antigravity.seedMessages(endpoint.seedContext).map(userMessage => ({ userMessage }));
    }
    return output;
  });
}

// Preserve byte offsets only through complete lines, including across UTF-8 boundaries.
async function incremental(file, previous = {}) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    const sample = async (at, length) => {
      const b = Buffer.alloc(length);
      const { bytesRead } = await handle.read(b, 0, length, at);
      return b.subarray(0, bytesRead).toString('hex');
    };
    let cursor = { ...previous }, offset = cursor.offset || 0;
    const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    const reset = cursor.identity !== identity || stat.size < (cursor.size || 0)
      || (stat.size === cursor.size && stat.mtimeMs !== cursor.mtime)
      || (offset && await sample(Math.max(0, offset - 128), Math.min(128, offset)) !== cursor.anchor);
    if (reset) { cursor = {}; offset = 0; }
    const records = [], marks = new Set();
    let bytesRead = 0;
    if (offset < stat.size) {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const stream = handle.createReadStream({ start: offset, end: stat.size - 1, autoClose: false });
      for await (const line of completeLines(stream)) {
        const text = decoder.decode(line);
        if (text) records.push(JSON.parse(text));
        for (const [, key] of text.matchAll(/\[session-sync:v2:([a-f0-9]{64}|seed)\]/g)) marks.add(key);
        offset += line.length + 1;
      }
      bytesRead = stream.bytesRead;
    }
    cursor = { ...cursor, offset, identity, size: stat.size, mtime: stat.mtimeMs,
      anchor: await sample(Math.max(0, offset - 128), Math.min(128, offset)) };
    return { records, marks, cursor, reset, bytesRead };
  } finally { await handle.close(); }
}

async function processInteractive(kind, { run = promisify(execFile), platform = process.platform, pid: ownPid = process.pid } = {}) {
  let commands;
  if (platform === 'win32') {
    const script = `$n=${ownPid}; $commands=@(); for($i=0;$i -lt 16;$i++){ $p=Get-CimInstance Win32_Process -Filter "ProcessId=$n"; if(!$p){break}; $commands+= @{name=$p.Name;command=$p.CommandLine}; $n=$p.ParentProcessId }; ConvertTo-Json -Compress -InputObject $commands`;
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 8000 });
    commands = JSON.parse(stdout);
  } else {
    const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,comm=,args='], { timeout: 2000 });
    const processes = new Map(stdout.trim().split('\n').map(line => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      return m ? [+m[1], { parent: +m[2], name: path.basename(m[3]), command: m[4] }] : [0, {}];
    }));
    commands = []; let pid = ownPid;
    for (let n = 0; n < 16 && processes.has(pid); n++) { const p = processes.get(pid); commands.push(p); pid = p.parent; }
  }
  const cli = commands.filter(p => new RegExp(`^${kind}(\\.exe)?$`, 'i').test(p.name)
    || new RegExp(`(?:^|\\s)["']?[^"'\\s]*[\\\\/]${kind}(?:\\.js)?["']?(?:\\s|$)`, 'i').test(p.command || ''));
  const excluded = kind === 'agy' ? /(?:^|\s)"?(?:-p|--print|--prompt|--input-format|--output-format|acp|--remote-agent)"?(?:\s|=|$)/
    : kind === 'claude' ? /(?:^|\s)"?(?:-p|--print)"?(?:\s|=|$)/ : /(?:^|\s)"?(?:exec|review|app-server)"?(?:\s|=|$)/;
  return cli.length > 0 && !cli.some(p => typeof p.command !== 'string' || !p.command.trim() || excluded.test(p.command));
}

async function eligible(kind, input, records, env = process.env, interactive = () => processInteractive(kind)) {
  if (env.SESSION_SYNC_EXCLUDE || env.SESSION_SYNC_BROKER || input.agent_id || input.isSidechain || input.is_sidechain) return false;
  if (kind === 'codex') {
    const meta = records.find(r => r.type === 'session_meta')?.payload;
    if (!['cli', 'vscode'].includes(meta?.source) || meta.parent_thread_id
      || (meta.thread_source && meta.thread_source !== 'user')) return false;
    // Shared-daemon CLI sessions inherit vscode/originator labels; thread_source belongs to this thread.
    if (meta.thread_source === 'user') return true;
    if (meta.source !== 'cli') return false;
  }
  if (kind === 'claude' && /[\\/]subagents[\\/]|[\\/]agent-[^\\/]+\.jsonl$/i.test(input.transcript_path)) return false;
  return Boolean(await interactive());
}

async function append(file, text) {
  file = await confined(file);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const handle = await fs.open(file, 'a', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
}

async function hook(kind, input, config, options = {}) {
  if (!clients.includes(kind)) throw Error('Invalid client');
  const isAgy = kind === 'antigravity';
  if (isAgy) input = antigravity.fromHook(input);
  const env = options.env || process.env;
  if (isAgy && env.SESSION_SYNC_ANTIGRAVITY_SEED) return seedHook(input, env);
  if (!input) return null;
  if (!input.session_id || !input.transcript_path || !input.cwd) return null;
  if (!(isAgy ? ['PreInvocation', 'Stop'] : ['SessionStart', 'UserPromptSubmit', 'Stop']).includes(input.hook_event_name)) return null;
  options = { ...options, env, deadline: Date.now() + 27000 };
  // Environment and input exclusions are cheap and must override a cached interactive session.
  if (env.SESSION_SYNC_EXCLUDE || env.SESSION_SYNC_BROKER || input.agent_id || input.isSidechain || input.is_sidechain) return null;
  if (!config) {
    config = kind === 'claude' ? configuration(input.cwd, env) : await profileConfig(input.cwd, env);
    if (kind === 'claude') {
      const project = await claudeProject(input, config);
      if (!same(project, config.cwd)) config = configuration(project, env);
      config = await sharedClaudeMirrorConfig(input, config);
    }
  } else if (!same(input.cwd, config.cwd)) return null;
  const readyClients = await registrations(config);
  readyClients.antigravity = isAgy || await antigravity.registered(config, same);
  if (!readyClients[kind] || clients.filter(client => readyClients[client]).length < 2) return null;
  if (isAgy) {
    const expected = antigravity.transcriptPaths(config.antigravityHome, input.session_id);
    const brain = await canonical(path.join(config.antigravityHome, 'brain'));
    const transcript = await canonical(input.transcript_path);
    const expectedReal = expected.map(file => path.join(brain, path.relative(path.join(config.antigravityHome, 'brain'), file)));
    if (!expectedReal.some(file => same(file, transcript))) {
      throw Error('Invalid Antigravity transcript path');
    }
  }
  const tokens = config.contextTokens ?? 50000;
  if (!Number.isFinite(tokens) || tokens < 512) throw Error('Sync context budget must be at least 512 tokens');
  const budget = Math.floor(tokens * 4);
  return withConfig(config, async () => {
    const root = await canonical(isAgy ? path.join(config.antigravityHome, 'brain') : kind === 'claude' ? config.claudeProjectsDir : config.codexSessionsDir);
    const rel = path.relative(root, await canonical(input.transcript_path));
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw Error('Transcript outside configured client directory');
    return lock(config.stateDir, async () => {
      const registryFile = path.join(config.stateDir, 'pairs.json');
      const registry = await readJson(registryFile, { version: 3, pairs: [] });
      if (registry.version !== 3 || !Array.isArray(registry.pairs)) throw Error('Invalid pair registry; legacy state must be imported explicitly');
      let mapping = registry.pairs.find(p => p[kind] === input.session_id);
      const newPair = !mapping;
      if (mapping && !/^[\w-]+$/.test(mapping.id)) throw Error('Invalid pair ID');
      let pair = mapping ? await readJson(path.join(config.stateDir, `${mapping.id}.json`)) : null;
      if (mapping && !pair) throw Error('Pair state missing');
      if (pair && pair[kind]?.id !== input.session_id) throw Error('Invalid pair checkpoint');
      const beforePair = pair ? JSON.stringify(pair) : null;
      if (pair && ((pair[kind].file && !await samePath(pair[kind].file, input.transcript_path)) || !await samePath(pair[kind].cwd, config.cwd))) throw Error('Session transcript path changed');
      const reads = {};
      async function scan(client, endpoint) {
        if (endpoint.mirror && !endpoint.seeded) return null;
        const clientRoot = await canonical(client === 'antigravity' ? path.join(config.antigravityHome, 'brain') : client === 'claude' ? config.claudeProjectsDir : config.codexSessionsDir);
        const relative = path.relative(clientRoot, await canonical(endpoint.file));
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw Error('Transcript outside configured client directory');
        const legacyCompact = client === 'codex' && !endpoint.mirror
          && endpoint.active?.compactKey && !endpoint.active.compactMessages;
        let read;
        try { read = await incremental(endpoint.file, endpoint.active && !legacyCompact ? endpoint.cursor : undefined); }
        catch (e) {
          if (e.code === 'ENOENT' && kind !== 'codex' && client === 'codex' && endpoint.mirror && endpoint.seeded
            && endpoint.managed === 'app-server' && (!endpoint.createdBy || endpoint.createdBy === 'agent-kit-session-sync')) {
            let compressed;
            try { compressed = await fs.stat(await confined(`${endpoint.file}.zst`)); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (compressed?.isFile()) {
              // Keep the old thread and its checkpoint; only the paired mirror is replaced.
              await write(path.join(config.stateDir, `${pair.id}.before-${endpoint.id}.json`), beforePair, true)
                .catch(error => { if (error.code !== 'EEXIST') throw error; });
              pair.codex = { id: randomUUID(), cwd: config.cwd, mirror: true, seeded: false, pending: [] };
              if (pair.antigravity?.active && originOf(pair) !== 'antigravity') {
                incoming(pair, 'codex', 'antigravity').snapshot = context.snapshot(pair.antigravity.active, budget);
              }
              return null;
            }
          }
          if (e.code === 'ENOENT' && (client === 'antigravity' || (endpoint.mirror && !endpoint.seeded) || (client === 'claude' && input.hook_event_name === 'SessionStart'))) return null;
          throw e;
        }
        if (client === 'antigravity') {
          read.marks = antigravity.acknowledgements(read.records);
          return read;
        }
        const meta = client === 'codex' ? read.records.find(r => r.type === 'session_meta')?.payload : read.records.find(r => r.sessionId);
        endpoint.meta = meta ? (client === 'claude' ? { sessionId: meta.sessionId, cwd: meta.cwd, version: meta.version }
          : { id: meta.id, cwd: meta.cwd, source: meta.source, thread_source: meta.thread_source, originator: meta.originator, cli_version: meta.cli_version, parent_thread_id: meta.parent_thread_id, session_sync: meta.session_sync }) : (read.reset ? null : endpoint.meta);
        if (endpoint.meta && (endpoint.meta.id ?? endpoint.meta.sessionId) !== endpoint.id) throw Error('Transcript/session ID mismatch');
        const recordedCwd = endpoint.meta?.cwd;
        // WSL Claude appends its own paths even when the hook and the existing pair are on Windows.
        const transcriptCwd = client === 'claude' && process.platform === 'win32'
          ? recordedCwd?.replace(/^\/mnt\/([a-z])(?:\/|$)/i, '$1:/') : recordedCwd;
        if (transcriptCwd && !await samePath(transcriptCwd, config.cwd)
          && !(client === 'claude' && within(config.cwd, transcriptCwd))) throw Error('Transcript cwd mismatch');
        return read;
      }
      const decisions = await processCache.decisions(config.stateDir);
      if (decisions.changed) await write(decisions.file, JSON.stringify(decisions.state));
      const decisionKey = `${kind}:${digest(input.session_id)}`;
      const sourceEndpoint = pair?.[kind] || { id: input.session_id, file: input.transcript_path, cwd: config.cwd };
      if (isAgy) sourceEndpoint.file ||= input.transcript_path;
      let cliIdentity = sourceEndpoint.cliIdentity;
      const start = isAgy ? input.hook_event_name === 'PreInvocation' : input.hook_event_name === 'SessionStart';
      const processName = isAgy ? 'agy' : kind;
      if (isAgy || start || sourceEndpoint.eligible === undefined) {
        cliIdentity = options.cliIdentity !== undefined ? options.cliIdentity
          : options.interactive ? `test-parent:${process.ppid}` : await processCache.identity(processName);
      }
      const decision = decisions.state.entries[decisionKey];
      if (!pair && cliIdentity && decision?.eligibilityVersion === ELIGIBILITY_VERSION && decision.cliIdentity === cliIdentity && same(decision.file, input.transcript_path)) return null;
      const needsAdmission = sourceEndpoint.eligible === undefined || sourceEndpoint.eligibilityVersion !== ELIGIBILITY_VERSION
        || ((isAgy || start) && (!cliIdentity || sourceEndpoint.cliIdentity !== cliIdentity));
      if (isAgy && needsAdmission
        && !await (options.interactive || (() => processInteractive(processName)))()) return null;
      reads[kind] = await scan(kind, sourceEndpoint);
      const source = reads[kind]?.records || [];
      const eligibilityRecords = kind === 'codex' ? [{ type: 'session_meta', payload: { ...sourceEndpoint.meta,
        ...(sourceEndpoint.mirror && sourceEndpoint.managed === 'app-server' && (!sourceEndpoint.createdBy || sourceEndpoint.createdBy === 'agent-kit-session-sync')
          ? { source: 'vscode', thread_source: 'user' } : {}) } }] : source;
      if (!pair && (source.some(r => r.type === 'session-sync-mirror') || (isAgy && reads[kind]?.marks.size) || sourceEndpoint.meta?.session_sync?.mirror
        || (sourceEndpoint.meta?.originator === 'agent-kit-session-sync' && sourceEndpoint.meta?.thread_source !== 'user'))) {
        throw Error(`Orphan mirror: refusing mirror of mirror. Session ${input.session_id} has no pair in ${registryFile}`);
      }
      if (needsAdmission) {
        sourceEndpoint.eligible = await eligible(kind, input, eligibilityRecords, env, isAgy ? async () => true : options.interactive);
        sourceEndpoint.cliIdentity = cliIdentity;
        sourceEndpoint.eligibilityVersion = ELIGIBILITY_VERSION;
      }
      sourceEndpoint.eligible = await eligible(kind, input, eligibilityRecords, env, async () => sourceEndpoint.eligible);
      if (!sourceEndpoint.eligible) {
        if (pair && JSON.stringify(pair) !== beforePair) await write(path.join(config.stateDir, `${pair.id}.json`), JSON.stringify(pair));
        else if (!pair) {
          processCache.remember(decisions.state, decisionKey, { file: input.transcript_path, cliIdentity, eligibilityVersion: ELIGIBILITY_VERSION });
          await write(decisions.file, JSON.stringify(decisions.state));
        }
        return null;
      }
      if (!pair) {
        pair = { id: randomUUID(), archiveSize: 0, known: [] };
        mapping = { id: pair.id };
        registry.pairs.push(mapping);
      }
      pair[kind] = sourceEndpoint;
      pair[kind].pending ||= [];
      const origin = originOf(pair);
      if (!origin) throw Error('Pair source missing');
      for (const client of clients) if (readyClients[client] && !pair[client]) {
        pair[client] = newMirror(client, config);
        if (!newPair || client === 'antigravity') pair[client].linking = true;
      }
      const pairFile = path.join(config.stateDir, `${pair.id}.json`);
      const checkpoint = async () => {
        for (const client of clients) if (pair[client]?.id) mapping[client] = pair[client].id;
        await write(pairFile, JSON.stringify(pair));
        await write(registryFile, JSON.stringify(registry));
      };
      const journal = path.join(config.stateDir, `${pair.id}.events`), known = new Set(pair.known);
      // An interrupted append is uncommitted until the atomic pair checkpoint records its size.
      await confined(journal);
      if (pair.archiveSize) {
        const st = await fs.stat(journal);
        if (st.size < pair.archiveSize) throw Error('Event archive truncated');
        if (st.size > pair.archiveSize) await fs.truncate(journal, pair.archiveSize);
      } else { try { await fs.truncate(journal, 0); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      const additions = [];
      const participants = clients.filter(client => pair[client]);
      const peers = client => participants.filter(peer => peer !== client);
      // Antigravity Stop determines which native steps have completed and can be exported.
      for (const client of [kind, ...peers(kind).filter(peer => peer !== 'antigravity')]) {
        const endpoint = pair[client];
        const read = reads[client] || await scan(client, endpoint);
        if (!read) continue;
        if (read.reset) {
          if (endpoint.cursor && pair.archiveSize) for await (const event of rows(journal)) known.add(event.key);
          endpoint.extraction = {}; endpoint.active = null;
        }
        if (!endpoint.mirror) names.observe(endpoint, client, read.records, read.reset);
        endpoint.extraction ||= {};
        if (client === 'antigravity' && endpoint.seedTitle) {
          endpoint.extraction.seedTitle = endpoint.seedTitle;
          endpoint.extraction.seedThrough = endpoint.seedThrough;
        }
        const events = extract(client, read.records, endpoint.id, endpoint.extraction);
        endpoint.cursor = read.cursor;
        for (const peer of peers(client)) delivery.acknowledge(incoming(pair, client, peer), read.marks);
        const rebuilding = !endpoint.active;
        endpoint.active ||= { tail: [], tailBytes: 0, summary: null, compactKey: null, omitted: false };
        for (const event of events) if (!known.has(event.key) || rebuilding) {
          const text = JSON.stringify(event) + '\n', length = Buffer.byteLength(text);
          const ref = { key: event.key, offset: pair.archiveSize, length, bytes: Buffer.byteLength(event.text) };
          if (!known.has(event.key)) for (const peer of peers(client)) incoming(pair, peer, client).pending.push(ref);
          context.update(endpoint, ref, event, budget);
          additions.push(text); pair.archiveSize += length; known.add(event.key);
        }
      }
      pair.known = [...known].slice(-256);
      if (additions.length) await append(journal, additions.join(''));
      for (const client of participants) for (const peer of peers(client)) {
        const endpoint = incoming(pair, client, peer), active = pair[peer].active;
        if (active && ((pair[client].linking && (active.summary || active.tail.length))
          || ((active.compactKey ?? null) !== (endpoint.compactAcknowledged ?? null) && active.compactKey !== endpoint.snapshot?.compactKey)
          || endpoint.pending.reduce((sum, ref) => sum + (ref.bytes ?? ref.length) + 120, 0) > budget - 1024)) {
          endpoint.snapshot = context.snapshot(active, budget); endpoint.pending = []; endpoint.inflight = [];
        }
      }
      for (const client of participants) delete pair[client].linking;
      if (pair.codex && !pair.codex.mirror) await names.sourceName(pair.codex, config, { env, connect: options.connectCodex || config.connectCodex, refresh: input.hook_event_name === 'SessionStart' && kind === 'codex' });
      if (newPair || participants.some(client => pair[client].mirror && !pair[client].seeded)) await checkpoint();
      for (const client of participants) if (readyClients[client] && pair[client].mirror && !pair[client].seeded) {
        const active = pair[origin].active;
        if (client === 'antigravity' && !active?.summary && !active?.tail.length) continue;
        const events = active && pair.archiveSize ? await context.materialize(journal, active, budget) : [];
        try {
          await createMirror(pair, client, config, events, { ...options, checkpoint,
            seedText: () => incomingText(pair, client, peers(client), journal, budget) });
        } catch (error) {
          if (client === 'claude') throw error;
          const message = `${client === 'codex' ? 'Codex' : 'Antigravity'} mirror deferred: ${error.message || JSON.stringify(error)}\n`;
          await fs.appendFile(await confined(path.join(config.stateDir, 'sync.log')), message, { mode: 0o600 });
          await write(pairFile, JSON.stringify(pair));
          continue;
        }
        if (client === 'antigravity') continue;
        const seeded = incoming(pair, client, origin);
        seeded.snapshot = null;
        seeded.pending = seeded.pending.filter(ref => ref.offset >= (pair[client].seedState?.cutoff ?? pair.archiveSize));
        seeded.compactAcknowledged = pair[client].seedState?.compactKey ?? active?.compactKey ?? null;
        delete pair[client].seedState;
      }
      for (const client of participants.filter(client => client !== 'antigravity')) {
        const endpoint = pair[client];
        if (!endpoint.mirror || !endpoint.seeded) continue;
        const title = names.title(pair[origin], origin);
        if (endpoint.appliedTitle === title) continue;
        try {
          if (client === 'codex') await names.renameCodex(endpoint, title, config, { env, connect: options.connectCodex || config.connectCodex });
          else await append(endpoint.file, jsonl([{ type: 'custom-title', sessionId: endpoint.id, customTitle: title }]));
          endpoint.appliedTitle = title;
        } catch (error) { await fs.appendFile(await confined(path.join(config.stateDir, 'sync.log')), `Mirror rename deferred: ${error.message}\n`, { mode: 0o600 }); }
      }
      let output = null;
      if (input.hook_event_name !== 'Stop' && !(pair[kind].mirror && !pair[kind].seeded)) {
        const text = await incomingText(pair, kind, peers(kind), journal, budget, options);
        if (text) output = isAgy ? { injectSteps: [{ userMessage: text }] }
          : { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: text } };
      }
      const afterPair = JSON.stringify(pair);
      if (afterPair !== beforePair) await write(pairFile, afterPair);
      return output;
    });
  });
}

function hookConfigs(script, { wsl = false } = {}) {
  const events = ['SessionStart', 'UserPromptSubmit', 'Stop'];
  const command = kind => `node "${script.replaceAll('\\', '/')}" hook ${kind}`;
  const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const adapter = quote(path.join(path.dirname(script), 'sync-wsl.py'));
  const node = quote(process.execPath);
  const claude = wsl ? {
    shell: 'bash',
    command: `if [ "$(uname -s)" = Linux ]; then exec python3 "$(wslpath -u ${adapter})" "$(wslpath -u ${node})"; else ${command('claude')}; fi`,
  } : { command: command('claude') };
  const hooks = Object.fromEntries(events.map(event => [event, [{ hooks: [{ type: 'command', ...claude, timeout: 30 }] }]]));
  const codex = events.map(event => `[[hooks.${event}]]\n[[hooks.${event}.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command('codex'))}\ntimeout = 30\n${event !== 'Stop' ? 'additionalContextLimit = 16000\n' : ''}`).join('\n');
  return { claude: { hooks }, codex };
}

module.exports = { configuration, hook, hookConfigs, incremental, extract, encode, eligible, processInteractive, withConfig, write, rows };
