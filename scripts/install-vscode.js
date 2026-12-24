/**
 * Install the VSIX that `npm run build:vsix` made for this version into VS Code.
 *   node scripts/install-vscode.js
 * A script instead of `dist/ledgerlm-*.vsix`, because the Windows shell does not expand `*`.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { version } = require('../package.json');

const root = path.join(__dirname, '..');
const vsix = `dist/ledgerlm-${version}.vsix`;
if (!fs.existsSync(path.join(root, vsix))) {
  console.error(`${vsix} is missing. Run "npm run build:vsix" first.`);
  process.exit(1);
}
// `code` is a .cmd file on Windows, which needs a shell. The path is relative, so it has no spaces.
const { status } = spawnSync(`code --install-extension ${vsix} --force`, { cwd: root, shell: true, stdio: 'inherit' });
process.exit(status ?? 1);
