'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const names = ['codex', 'kimi', 'opencode', 'claude', 'antigravity'];
const READ_ONLY_SHELL_LEVELS = { off: 0, safe: 1, 'non-network': 2, denylist: 3 };
const READ_ONLY_SHELL_MODES = Object.keys(READ_ONLY_SHELL_LEVELS);
const ANTIGRAVITY_MODE_LEVELS = { plan: 0, default: 1, 'accept-edits': 2, auto: 3 };
const ANTIGRAVITY_MODES = Object.keys(ANTIGRAVITY_MODE_LEVELS);
const MCP_TOOL_PATTERN = /^[\w.-]+\/(?:[\w.-]+|\*)$/;

function mcpCoveredBy(entry, allowed) {
  if (allowed.includes(entry)) return true;
  const [server, tool] = entry.split('/');
  return tool !== '*' && allowed.includes(`${server}/*`);
}

function narrowMcpTools(current, project) {
  const result = [];
  const add = entry => { if (!result.includes(entry)) result.push(entry); };
  for (const entry of project) {
    if (mcpCoveredBy(entry, current)) add(entry);
    else if (entry.endsWith('/*')) {
      const prefix = entry.slice(0, -1);
      for (const existing of current) if (existing.startsWith(prefix)) add(existing);
    }
  }
  return result;
}

function read(file, project = false) {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw Error(`Invalid agent policy ${file}: ${e.message}`); }
  const object = x => x && typeof x === 'object' && !Array.isArray(x);
  if (!object(value) || Object.keys(value).some(k => !['priority', 'connectors'].includes(k))) throw Error(`Invalid agent policy ${file}`);
  if (value.priority !== undefined && (!Array.isArray(value.priority) || value.priority.some(x => !names.includes(x)) || new Set(value.priority).size !== value.priority.length)) throw Error(`Invalid priority in ${file}`);
  if (value.connectors !== undefined && !object(value.connectors)) throw Error(`Invalid connectors in ${file}`);
  const keys = ['enabled', 'models', 'executable', 'wslDistro', 'readOnlyMcpTools', 'allowAllMcpTools', 'shellCommands', 'readOnlyShell', 'defaultMode'];
  for (const [name, config] of Object.entries(value.connectors || {})) {
    if (!names.includes(name) || !object(config) || Object.keys(config).some(k => !keys.includes(k))
      || (config.enabled !== undefined && typeof config.enabled !== 'boolean')
      || (!project && config.wslDistro !== undefined && (name !== 'antigravity'
        || typeof config.wslDistro !== 'string' || !/^[\w.][\w. -]*$/.test(config.wslDistro)))
      || (config.allowAllMcpTools !== undefined && (name !== 'antigravity' || typeof config.allowAllMcpTools !== 'boolean'))
      || (!project && config.executable !== undefined && (typeof config.executable !== 'string' || !config.executable.trim()))
      || (config.models !== undefined && (!Array.isArray(config.models) || config.models.some(x => typeof x !== 'string' || !x.trim())))) throw Error(`Invalid connector ${name} in ${file}`);
    if (config.readOnlyMcpTools !== undefined && (name !== 'antigravity' || !Array.isArray(config.readOnlyMcpTools)
      || config.readOnlyMcpTools.some(tool => typeof tool !== 'string' || !MCP_TOOL_PATTERN.test(tool)))) {
      throw Error(`Invalid readOnlyMcpTools for ${name} in ${file}; expected server/tool or server/* entries`);
    }
    if (config.readOnlyShell !== undefined && (name !== 'antigravity' || !READ_ONLY_SHELL_MODES.includes(config.readOnlyShell))) {
      throw Error(`Invalid readOnlyShell for ${name} in ${file}; expected ${READ_ONLY_SHELL_MODES.join(', ')}`);
    }
    if (config.defaultMode !== undefined && (name !== 'antigravity' || !ANTIGRAVITY_MODES.includes(config.defaultMode))) {
      throw Error(`Invalid defaultMode for ${name} in ${file}; expected ${ANTIGRAVITY_MODES.join(', ')}`);
    }
    if (config.shellCommands !== undefined) {
      try {
        if (name !== 'antigravity' || !object(config.shellCommands)) throw Error();
        for (const [decision, patterns] of Object.entries(config.shellCommands)) {
          if (!['allow', 'deny'].includes(decision) || !Array.isArray(patterns)) throw Error();
          for (const pattern of patterns) {
            if (typeof pattern !== 'string' || !pattern.trim()) throw Error();
            new RegExp(`^(?:${pattern})$`);
          }
        }
      } catch {
        throw Error(`Invalid shellCommands for ${name} in ${file}; expected allow and deny regular expressions`);
      }
    }
  }
  return value;
}
function resolve({ env = process.env, cwd = process.cwd(), connector, model } = {}) {
  const home = path.resolve(env.HOME || env.USERPROFILE || os.homedir());
  const global = read(path.join(home, '.config', 'agent-kit', 'agents.json'));
  const projects = [];
  const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  for (let dir = path.resolve(cwd);; dir = path.dirname(dir)) {
    if (!samePath(dir, home)) projects.push(path.join(dir, '.agent-kit', 'agents.json'));
    if (path.dirname(dir) === dir) break;
  }
  const effective = {};
  for (const name of names) {
    const config = global.connectors?.[name] || {};
    effective[name] = { enabled: name === 'opencode' ? config.enabled === true : config.enabled !== false, models: config.models,
      readOnlyMcpTools: config.readOnlyMcpTools || [], allowAllMcpTools: config.allowAllMcpTools === true,
      readOnlyShell: config.readOnlyShell || 'off',
      defaultMode: config.defaultMode || 'default',
      shellCommands: { allow: config.shellCommands?.allow || [], deny: config.shellCommands?.deny || [] } };
  }
  let priority = global.priority ?? ['codex', 'kimi', 'opencode'];
  for (const file of projects.reverse()) {
    const project = read(file, true);
    priority = project.priority ?? priority;
    for (const name of names) {
      const config = project.connectors?.[name] || {}, current = effective[name];
      if (config.enabled === false) current.enabled = false;
      if (config.models) current.models = current.models ? current.models.filter(model => config.models.includes(model)) : config.models;
      if (config.readOnlyMcpTools) current.readOnlyMcpTools = narrowMcpTools(current.readOnlyMcpTools, config.readOnlyMcpTools);
      if (config.allowAllMcpTools === false || config.readOnlyMcpTools) current.allowAllMcpTools = false;
      if (config.readOnlyShell !== undefined && READ_ONLY_SHELL_LEVELS[config.readOnlyShell] < READ_ONLY_SHELL_LEVELS[current.readOnlyShell]) {
        current.readOnlyShell = config.readOnlyShell;
      }
      if (config.defaultMode !== undefined && ANTIGRAVITY_MODE_LEVELS[config.defaultMode] < ANTIGRAVITY_MODE_LEVELS[current.defaultMode]) {
        current.defaultMode = config.defaultMode;
      }
      if (config.shellCommands?.allow) current.shellCommands.allow = current.shellCommands.allow
        .filter(pattern => config.shellCommands.allow.includes(pattern));
      if (config.shellCommands?.deny) current.shellCommands.deny = [...new Set([...current.shellCommands.deny, ...config.shellCommands.deny])];
    }
  }
  connector ??= priority.find(name => effective[name].enabled);
  if (!names.includes(connector)) throw Error(`Unknown connector ${connector}`);
  const config = effective[connector];
  if (!config.enabled) throw Error(`Connector ${connector} is disabled`);
  if (connector === 'opencode' && (!global.connectors?.opencode?.models?.length || !model)) throw Error('OpenCode requires a global model allowlist and explicit model');
  if (config.models && (!model || !config.models.includes(model))) throw Error(`Model is not allowed for ${connector}: ${model}`);
  return { connector, agent: connector, executable: global.connectors?.[connector]?.executable,
    wslDistro: global.connectors?.[connector]?.wslDistro,
    readOnlyMcpTools: config.readOnlyMcpTools, allowAllMcpTools: config.allowAllMcpTools,
    readOnlyShell: config.readOnlyShell, defaultMode: config.defaultMode, shellCommands: config.shellCommands };
}
module.exports = { resolve, read, connectorNames: names, READ_ONLY_SHELL_MODES, ANTIGRAVITY_MODES };
