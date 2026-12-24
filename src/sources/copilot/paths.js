/**
 * @fileoverview Where VS Code keeps Copilot's logs, on every platform.
 */

const fs = require('fs');
const path = require('path');

let derivedUserDir = null;

/** Register the extension globalStorage path, which tells us the user folder of this VS Code (custom, portable or in a container). */
function setGlobalStorageBase(globalStorageFsPath) {
  derivedUserDir = globalStorageFsPath ? path.dirname(path.dirname(globalStorageFsPath)) : null;
}

/** `sub` in every VS Code user folder that has it (Stable + Insiders on all OSes, and this VS Code's own). */
function inUserDirs(...sub) {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const appdata = process.env.APPDATA;
  const candidates = [
    path.join(home, 'Library/Application Support/Code/User'),
    path.join(home, 'Library/Application Support/Code - Insiders/User'),
    ...(appdata ? [
      path.join(appdata, 'Code/User'),
      path.join(appdata, 'Code - Insiders/User'),
    ] : []),
    path.join(home, '.config/Code/User'),
    path.join(home, '.config/Code - Insiders/User'),
    ...(derivedUserDir ? [derivedUserDir] : []),
  ];
  // VS Code writes a Windows drive letter in lower case, the environment in upper case.
  const spelling = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  return candidates.map((dir) => path.join(dir, ...sub))
    .filter((p, i, all) => all.findIndex((q) => spelling(q) === spelling(p)) === i && fs.existsSync(p));
}

/** Folders with one sub-folder per project that was opened. */
const getWorkspaceStoragePaths = () => inUserDirs('workspaceStorage');
/** Copilot's folders for chats started in a window with no folder open. */
const getGlobalStoragePaths = () => inUserDirs('globalStorage', 'github.copilot-chat');

/** Decode a workspace.json folder/workspace URI to a filesystem path. */
function decodeWorkspacePath(raw) {
  if (!raw) return null;
  try {
    // decodeURIComponent turns %20 -> space, %3A -> ':' etc.
    const pathname = decodeURIComponent(new URL(raw).pathname);
    return pathname.replace(/^\/([A-Za-z]:)/, '$1') || null;
  } catch {
    try { return decodeURIComponent(raw.replace(/^file:\/\/\//, '/')) || null; }
    catch { return raw.replace(/^file:\/\/\//, '/') || null; }
  }
}

module.exports = { setGlobalStorageBase, getWorkspaceStoragePaths, getGlobalStoragePaths, decodeWorkspacePath };
