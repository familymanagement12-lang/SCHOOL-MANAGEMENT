const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Readable } = require('stream');
const assignmentStorage = require('../backend/src/services/assignmentStorage');
const databaseFileStorage = require('../backend/src/services/databaseFileStorage');
const { SOURCES, readS3Body, backfillSourceFile } = require('./backfill_s3_files_to_postgres');

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lKQAAAAASUVORK5CYII=',
  'base64'
);

test('backfill covers every legacy file association and reads bounded stream bodies exactly', async () => {
  assert.deepEqual(SOURCES.map((source) => source.table), [
    'learning_material_files',
    'assignment_attachments',
    'assignment_submission_files',
  ]);
  assert.deepEqual(await readS3Body(Readable.from([png.subarray(0, 5), png.subarray(5)])), png);
});

test('verified backfill rows are checked under tenant scope and skipped without reading S3', async () => {
  const originalGet = assignmentStorage.getPrivateFile;
  const originalRead = databaseFileStorage.getFile;
  const statements = [];
  const checksum = crypto.createHash('sha256').update(png).digest('hex');
  let s3Reads = 0;
  assignmentStorage.getPrivateFile = async () => {
    s3Reads += 1;
    throw new Error('A verified row should not need S3.');
  };
  databaseFileStorage.getFile = async ({ client }) => {
    assert.ok(statements.some((sql) => /set_config\('app\.school_id'/.test(sql)));
    return { file_data: png, file_size: png.length, sha256: checksum };
  };
  const client = {
    async query(sql) {
      statements.push(sql);
      if (/SELECT status,target_stored_file_id/.test(sql)) {
        return {
          rows: [{
            status: 'VERIFIED', target_stored_file_id: 90,
            source_sha256: checksum, source_file_size: png.length,
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    },
  };
  try {
    const result = await backfillSourceFile(client, SOURCES[0], {
      id: 12, school_id: 3, storage_key: 'school/3/legacy.png',
      original_name: 'notes.png', content_type: 'image/png',
      file_size: png.length, uploaded_by: 22, stored_file_id: 90,
    });
    assert.equal(result, 'skipped');
    assert.equal(s3Reads, 0);
    assert.ok(statements.indexOf('BEGIN') < statements.findIndex((sql) => /set_config\('app\.school_id'/.test(sql)));
    assert.equal(statements.at(-1), 'COMMIT');
  } finally {
    assignmentStorage.getPrivateFile = originalGet;
    databaseFileStorage.getFile = originalRead;
  }
});

test('backfill switches the legacy reference only after byte-for-byte size and checksum verification', async () => {
  const originalGet = assignmentStorage.getPrivateFile;
  const originalStore = databaseFileStorage.storeFile;
  const originalRead = databaseFileStorage.getFile;
  const operations = [];
  const checksum = crypto.createHash('sha256').update(png).digest('hex');
  assignmentStorage.getPrivateFile = async () => ({ Body: png });
  databaseFileStorage.storeFile = async () => {
    operations.push('store');
    return { id: 90, file_size: png.length, sha256: checksum };
  };
  databaseFileStorage.getFile = async () => {
    operations.push('verify');
    return { id: 90, file_data: png, file_size: png.length, sha256: checksum };
  };
  const client = {
    async query(sql) {
      operations.push(sql);
      if (/SELECT status,target_stored_file_id/.test(sql)) return { rows: [], rowCount: 0 };
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (/SELECT stored_file_id,storage_key/.test(sql)) {
        return { rows: [{ stored_file_id: null, storage_key: 'school/3/legacy.png' }], rowCount: 1 };
      }
      if (/UPDATE public\.learning_material_files SET stored_file_id/.test(sql)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
  };
  try {
    const result = await backfillSourceFile(client, SOURCES[0], {
      id: 12, school_id: 3, storage_key: 'school/3/legacy.png',
      original_name: 'notes.png', content_type: 'image/png',
      file_size: png.length, uploaded_by: 22, stored_file_id: null,
    });
    assert.equal(result, 'copied');
    const verifyIndex = operations.indexOf('verify');
    const linkIndex = operations.findIndex((operation) => typeof operation === 'string'
      && /UPDATE public\.learning_material_files SET stored_file_id/.test(operation));
    assert.ok(verifyIndex >= 0 && linkIndex > verifyIndex);
    assert.equal(operations.includes('COMMIT'), true);
    assert.equal(operations.includes('ROLLBACK'), false);
  } finally {
    assignmentStorage.getPrivateFile = originalGet;
    databaseFileStorage.storeFile = originalStore;
    databaseFileStorage.getFile = originalRead;
  }
});

test('backfill records a failed verification without switching the legacy reference', async () => {
  const originalGet = assignmentStorage.getPrivateFile;
  const originalStore = databaseFileStorage.storeFile;
  const originalRead = databaseFileStorage.getFile;
  const operations = [];
  assignmentStorage.getPrivateFile = async () => ({ Body: png });
  databaseFileStorage.storeFile = async () => ({ id: 90, file_size: png.length });
  databaseFileStorage.getFile = async () => ({
    id: 90, file_data: Buffer.from('different'), file_size: 9,
    sha256: crypto.createHash('sha256').update('different').digest('hex'),
  });
  const client = {
    async query(sql) {
      operations.push(sql);
      if (/SELECT status,target_stored_file_id/.test(sql)) return { rows: [], rowCount: 0 };
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (/SELECT stored_file_id,storage_key/.test(sql)) {
        return { rows: [{ stored_file_id: null, storage_key: 'school/3/legacy.png' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
  try {
    const result = await backfillSourceFile(client, SOURCES[0], {
      id: 12, school_id: 3, storage_key: 'school/3/legacy.png',
      original_name: 'notes.png', content_type: 'image/png',
      file_size: png.length, uploaded_by: 22, stored_file_id: null,
    });
    assert.equal(result, 'failed');
    assert.equal(operations.some((sql) => /UPDATE public\.learning_material_files SET stored_file_id/.test(sql)), false);
    assert.equal(operations.includes('ROLLBACK'), true);
    assert.ok(operations.some((sql) => /status='FAILED'/.test(sql)));
  } finally {
    assignmentStorage.getPrivateFile = originalGet;
    databaseFileStorage.storeFile = originalStore;
    databaseFileStorage.getFile = originalRead;
  }
});
