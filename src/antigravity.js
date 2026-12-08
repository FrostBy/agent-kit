'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { ANTIGRAVITY_DIR, readJson, writeJson, forwardSlashes } = require('./util');
const { render } = require('./render');

async function renderAntigravity(snapshot, config, now = Date.now(), sources = {}) {
  const effort = snapshot.model?.effort;
  const name = snapshot.model?.display_name;
  const suffix = typeof effort === 'string' && effort ? ` (${effort.toLowerCase()})` : '';
  const model = suffix && typeof name === 'string' && name.toLowerCase().endsWith(suffix)
    ? { ...snapshot.model, display_name: name.slice(0, -suffix.length) } : snapshot.model;
  const input = {
    ...snapshot,
    harness: 'antigravity',
    session_id: snapshot.session_id || snapshot.conversation_id,
    session_name: snapshot.conversation_title,
    model,
    effort: { level: effort },
    mode: snapshot.cycle_mode || 'default',
  };
  return render(input, config, now, {
    ...sources,
    // Antigravity supplies its own usage; Claude credentials and transcript readers do not apply.
    usage: () => null, plan: () => null, today: () => null, transcript: () => null,
  });
}

function configureStatusline({ dir = ANTIGRAVITY_DIR, remove = false, log = console.log } = {}) {
  const settingsPath = path.join(dir, 'settings.json');
  const backupPath = path.join(dir, 'agent-kit-statusline.backup.json');
  const settings = readJson(settingsPath);
  if (fs.existsSync(settingsPath) && (!settings || typeof settings !== 'object' || Array.isArray(settings))) {
    throw new Error(`cannot parse ${settingsPath}, not touching it`);
  }
  const current = settings || {};
  if (remove) {
    const backup = readJson(backupPath);
    if (!backup) { log('no Antigravity statusline backup found'); return; }
    if (backup.statusLine == null) delete current.statusLine;
    else current.statusLine = backup.statusLine;
    writeJson(settingsPath, current);
    fs.unlinkSync(backupPath);
    log('restored previous Antigravity statusLine');
    return;
  }
  if (!fs.existsSync(backupPath)) writeJson(backupPath, { statusLine: current.statusLine ?? null });
  const entry = path.resolve(__dirname, '..', 'statusline.js');
  let command = `"${forwardSlashes(process.execPath)}" "${forwardSlashes(entry)}" --antigravity`;
  if (process.platform === 'win32') {
    // agy's cmd /c launch escapes embedded double quotes, so pass the path without them.
    const encodedPath = Buffer.from(entry).toString('base64');
    command = `node -e process.argv.splice(1,0,Buffer.from('${encodedPath}','base64').toString());require(process.argv[1]) -- --antigravity`;
  }
  current.statusLine = { type: 'command', command, padding: 0 };
  writeJson(settingsPath, current);
  log(`installed Antigravity statusline: ${settingsPath}`);
}

module.exports = { renderAntigravity, configureStatusline };
