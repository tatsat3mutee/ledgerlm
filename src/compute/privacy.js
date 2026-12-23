/**
 * @fileoverview Privacy / redaction helpers for enterprise deployments.
 *
 * When `ledgerLM.privacyMode` is "redacted", raw user prompt titles are stripped
 * and full local filesystem workspace paths are replaced with deterministic,
 * opaque SHA-256 project tags (`ws-<8-hex>`) so sessions can still be grouped
 * by project without leaking prompts, usernames, or client folder names.
 */

const crypto = require('crypto');

const PRIVACY_MODES = ['off', 'redacted'];

function normalizePrivacyMode(mode) {
  return mode === 'redacted' ? 'redacted' : 'off';
}

function isRedacted(mode) {
  return normalizePrivacyMode(mode) === 'redacted';
}

/**
 * Redact a workspace path to a deterministic opaque identifier (`ws-<8-hex>`).
 * Already-redacted tags pass through unchanged so repeated redaction is idempotent.
 */
function redactWorkspace(workspace) {
  if (!workspace) return null;
  const s = String(workspace).trim();
  if (!s) return null;
  if (/^ws-[0-9a-f]{8}$/.test(s)) return s;
  const normalized = s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const digest = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8);
  return `ws-${digest}`;
}

/** Apply the configured privacy mode to a session title and workspace. */
function applyPrivacy({ title, workspace }, mode) {
  if (!isRedacted(mode)) return { title: title || null, workspace: workspace || null };
  return {
    title: null,
    workspace: redactWorkspace(workspace),
  };
}

module.exports = { PRIVACY_MODES, normalizePrivacyMode, isRedacted, redactWorkspace, applyPrivacy };
