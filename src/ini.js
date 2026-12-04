'use strict';

/**
 * Minimal INI parser & serializer tailored for Assetto Corsa .ini files.
 * Preserves existing sections and keys while allowing targeted updates.
 */
function parseIni(content) {
  const result = {};
  let currentSection = null;
  const lines = String(content || '').split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      currentSection = line.slice(1, -1).trim();
      if (!result[currentSection]) {
        result[currentSection] = {};
      }
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex !== -1 && currentSection) {
      const key = line.slice(0, eqIndex).trim();
      const val = line.slice(eqIndex + 1).trim();
      result[currentSection][key] = val;
    }
  }
  return result;
}

function serializeIni(obj) {
  const chunks = [];
  for (const [section, entries] of Object.entries(obj)) {
    chunks.push(`[${section}]`);
    for (const [key, value] of Object.entries(entries)) {
      chunks.push(`${key}=${value === undefined || value === null ? '' : value}`);
    }
    chunks.push('');
  }
  return chunks.join('\r\n');
}

module.exports = { parseIni, serializeIni };
