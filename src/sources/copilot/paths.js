/**
 * @fileoverview Where VS Code keeps Copilot's logs, on every platform.
 */

const fs = require('fs');
const path = require('path');

let derivedUserDir = null;

/** Register the extension globalStorage path; lets us derive VS Code's user folder in containers. */
function setGlobalStorageBase(globalStorageFsPath) {
  if (globalStorageFsPath) {
    derivedUserDir = path.dirname(path.dirname(globalStorageFsPath));
  }
}

/** `sub` in every VS Code user folder that has it (Stable + Insiders, all OSes). */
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
  ];
  const existing = (dirs) => dirs.map((dir) => path.join(dir, ...sub)).filter((p) => fs.existsSync(p));
  const found = existing(candidates);
  return found.length || !derivedUserDir ? found : existing([derivedUserDir]);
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
