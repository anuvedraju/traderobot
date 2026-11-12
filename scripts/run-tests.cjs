const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..');
let failed = false;
for (const file of fs.readdirSync(__dirname).filter(name => /^test-.*\.cjs$/.test(name)).sort()) {
  const result = spawnSync(process.execPath, [path.join(__dirname, file)], {
    cwd: root, stdio: 'inherit', timeout: 30000,
  });
  if (result.error || result.status !== 0) {
    failed = true;
    console.error(`FAIL: ${file}${result.error ? ` (${result.error.message})` : ''}`);
  }
}
process.exitCode = failed ? 1 : 0;
