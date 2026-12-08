const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadLocalEnvironment } = require('./envLoader');

test('local environment loading does not override injected variables', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mccarthy-env-'));
  const envFile = path.join(temp, '.env.local');
  fs.writeFileSync(envFile, 'FILE_STORAGE_PROVIDER=neon\nJWT_SECRET=from-file\n');
  const env = { FILE_STORAGE_PROVIDER: 'database', JWT_SECRET: 'injected-value' };
  const loaded = loadLocalEnvironment({ cwd: temp, env });
  assert.equal(env.FILE_STORAGE_PROVIDER, 'database');
  assert.equal(env.JWT_SECRET, 'injected-value');
  assert.equal(loaded.includes(envFile), true);
  fs.rmSync(temp, { recursive: true, force: true });
});
