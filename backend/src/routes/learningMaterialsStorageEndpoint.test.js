const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('../app');

test('GET /api/learning-materials/storage/usage is mounted and requires authentication', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/learning-materials/storage/usage`);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { message: 'Authorization header missing' });
});
