const test = require('node:test');
const assert = require('node:assert/strict');
const provider = require('./fileStorageProvider');
const databaseFileStorage = require('./databaseFileStorage');
const assignmentStorage = require('./assignmentStorage');
const neonObjectStorage = require('./neonObjectStorage');
const storageReconciliation = require('./storageReconciliation');

test('provider defaults to BYTEA and routes legacy S3 keys safely', async () => {
  const previousProvider = process.env.FILE_STORAGE_PROVIDER;
  const originalStore = databaseFileStorage.storeFile;
  const originalGet = assignmentStorage.getPrivateFile;
  delete process.env.FILE_STORAGE_PROVIDER;
  databaseFileStorage.storeFile = async () => ({ id: 17, file_size: 10 });
  assignmentStorage.getPrivateFile = async (key) => ({ Body: `s3:${key}` });
  try {
    const stored = await provider.storeFile({
      client: { query() {} }, schoolId: 1, uploadedBy: 2,
      file: { originalname: 'notes.png', buffer: Buffer.alloc(10) },
      assignmentId: 3, resource: 'assignments', kind: 'attachment',
    });
    assert.equal(stored.provider, 'database');
    assert.equal(stored.stored_file_id, 17);
  } finally {
    databaseFileStorage.storeFile = originalStore;
    assignmentStorage.getPrivateFile = originalGet;
    if (previousProvider === undefined) delete process.env.FILE_STORAGE_PROVIDER;
    else process.env.FILE_STORAGE_PROVIDER = previousProvider;
  }
});

test('S3 storage keys are bound to their school, resource, record, and file category', async () => {
  const originalGet = assignmentStorage.getPrivateFile;
  const key = 'school/1/assignments/3/attachment/123e4567-e89b-42d3-a456-426614174000';
  assignmentStorage.getPrivateFile = async (storageKey) => ({ Body: `s3:${storageKey}` });
  try {
    const stream = await provider.getFileStream({
      fileId: null,
      storageKey: key,
      schoolId: 1,
      resource: 'assignments',
      resourceId: 3,
      kind: 'attachment',
    });
    assert.equal(stream, `s3:${key}`);
    await assert.rejects(
      provider.getFileStream({
        fileId: null,
        storageKey: key,
        schoolId: 1,
        resource: 'assignments',
        resourceId: 4,
        kind: 'attachment',
      }),
      { status: 403 }
    );
    await assert.rejects(
      provider.getFileStream({
        fileId: null,
        storageKey: key,
        schoolId: 1,
        resource: 'learning-materials',
        resourceId: 3,
        kind: 'resource',
      }),
      { status: 403 }
    );
  } finally {
    assignmentStorage.getPrivateFile = originalGet;
  }
});

test('Neon provider uses unpredictable object keys and Neon download routing', async () => {
  const previousProvider = process.env.FILE_STORAGE_PROVIDER;
  const originalPut = neonObjectStorage.putPrivateFile;
  const originalGet = neonObjectStorage.getPrivateFile;
  const originalMarkAvailable = storageReconciliation.markObjectAvailable;
  process.env.FILE_STORAGE_PROVIDER = 'neon';
  const sha = 'a'.repeat(64);
  const key = `neon/school/1/assignments/3/attachment/${sha}`;
  neonObjectStorage.putPrivateFile = async () => ({
    storage_key: key,
    original_name: 'notes.pdf',
    content_type: 'application/pdf',
    file_size: 100,
  });
  storageReconciliation.markObjectAvailable = async () => true;

  test('provider rejects unknown provider and cross-school Neon keys', async () => {
    const previousProvider = process.env.FILE_STORAGE_PROVIDER;
    process.env.FILE_STORAGE_PROVIDER = 'unknown';
    assert.throws(() => provider.getProvider(), /Unsupported file-storage provider/);
    if (previousProvider === undefined) delete process.env.FILE_STORAGE_PROVIDER;
    else process.env.FILE_STORAGE_PROVIDER = previousProvider;
    process.env.FILE_STORAGE_PROVIDER = 'neon';
    await assert.rejects(
      provider.getFileStream({
        fileId: null,
        storageKey: `neon/school/2/assignments/3/attachment/${'a'.repeat(64)}`,
        schoolId: 1,
        resource: 'assignments',
        resourceId: 3,
      }),
      { status: 403 }
    );
    if (previousProvider === undefined) delete process.env.FILE_STORAGE_PROVIDER;
    else process.env.FILE_STORAGE_PROVIDER = previousProvider;
  });
  neonObjectStorage.getPrivateFile = async ({ storageKey }) => ({ Body: `neon:${storageKey}` });
  try {
    const stored = await provider.storeFile({
      pool: {},
      client: { async query() {} }, schoolId: 1, uploadedBy: 2,
      file: { originalname: 'notes.pdf', buffer: Buffer.alloc(100) },
      assignmentId: 3, resource: 'assignments', kind: 'attachment',
    });
    assert.equal(stored.provider, 'neon');
    assert.match(stored.storage_key, /^neon\/school\/1\//);
    const stream = await provider.getFileStream({
      fileId: null, storageKey: stored.storage_key, schoolId: 1,
    });
    assert.equal(stream, `neon:${stored.storage_key}`);
  } finally {
    neonObjectStorage.putPrivateFile = originalPut;
    neonObjectStorage.getPrivateFile = originalGet;
    storageReconciliation.markObjectAvailable = originalMarkAvailable;
    if (previousProvider === undefined) delete process.env.FILE_STORAGE_PROVIDER;
    else process.env.FILE_STORAGE_PROVIDER = previousProvider;
  }
});
