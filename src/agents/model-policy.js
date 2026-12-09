'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const names = ['codex', 'kimi', 'opencode', 'claude', 'antigravity'];
function read(file, project = false) {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw Error(`Invalid agent policy ${file}: ${e.message}`); }
  const object = x => x && typeof x === 'object' && !Array.isArray(x);
  if (!object(value) || Object.keys(value).some(k => !['priority', 'connectors'].includes(k))) throw Error(`Invalid agent policy ${file}`);
  if (value.priority !== undefined && (!Array.isArray(value.priority) || value.priority.some(x => !names.includes(x)) || new Set(value.priority).size !== value.priority.length)) throw Error(`Invalid priority in ${file}`);
  if (value.connectors !== undefined && !object(value.connectors)) throw Error(`Invalid connectors in ${file}`);
  const keys = ['enabled', 'models', 'executable', 'readOnlyMcpTools', 'allowAllMcpTools', 'shellCommands'];
  for (const [name, config] of Object.entries(value.connectors || {})) {
    if (!names.includes(name) || !object(config) || Object.keys(config).some(k => !keys.includes(k))
      || (config.enabled !== undefined && typeof config.enabled !== 'boolean')
      || (config.allowAllMcpTools !== undefined && (name !== 'antigravity' || typeof config.allowAllMcpTools !== 'boolean'))
      || (!project && config.executable !== undefined && (typeof config.executable !== 'string' || !config.executable.trim()))
      || (config.models !== undefined && (!Array.isArray(config.models) || config.models.some(x => typeof x !== 'string' || !x.trim())))) throw Error(`Invalid connector ${name} in ${file}`);
    if (config.readOnlyMcpTools !== undefined && (name !== 'antigravity' || !Array.isArray(config.readOnlyMcpTools)
      || config.readOnlyMcpTools.some(tool => typeof tool !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(tool)))) {
      throw Error(`Invalid readOnlyMcpTools for ${name} in ${file}; expected exact server/tool pairs`);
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
      if (config.readOnlyMcpTools) current.readOnlyMcpTools = current.readOnlyMcpTools.filter(tool => config.readOnlyMcpTools.includes(tool));
      if (config.allowAllMcpTools === false || config.readOnlyMcpTools) current.allowAllMcpTools = false;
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
    readOnlyMcpTools: config.readOnlyMcpTools, allowAllMcpTools: config.allowAllMcpTools,
    shellCommands: config.shellCommands };
}
module.exports = { resolve, connectorNames: names };
