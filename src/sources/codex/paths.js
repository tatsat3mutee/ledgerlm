/**
 * @fileoverview Resolve the folders where Codex CLI keeps its sessions.
 *
 * Codex CLI records every session as a rollout file under:
 *   ~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<timestamp>-<uuid>.jsonl
 *   ~/.codex/archived_sessions/rollout-<timestamp>-<uuid>.jsonl
 *
 * Default home: ~/.codex. Honors $CODEX_HOME and an explicit override
 * (the ledgerLM.codexHome setting, passed in).
 */

const fs = require('fs');
const path = require('path');

/**
 * @param {string} [override] - ledgerLM.codexHome (a .codex home dir), optional.
 * @returns {string[]} the live and the archived sessions folder, whichever exist, live first.
 */
function getCodexRoots(override) {
  const home = override
    || process.env.CODEX_HOME
    || path.join(process.env.USERPROFILE || process.env.HOME || '', '.codex');
  // Allow the override to point either at the .codex dir or directly at sessions/.
  const base = path.basename(home) === 'sessions' && fs.existsSync(home) ? path.dirname(home) : home;
  return ['sessions', 'archived_sessions'].map((name) => path.join(base, name)).filter((dir) => fs.existsSync(dir));
}

module.exports = { getCodexRoots };
