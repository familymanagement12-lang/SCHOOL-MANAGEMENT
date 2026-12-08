const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const pool = require('../config/db');
const storage = require('./databaseFileStorage');

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lKQAAAAASUVORK5CYII=',
  'base64'
);

const setCapacity = (values = {}) => {
  const keys = [
    'DATABASE_FILE_STORAGE_MAX_FILE_BYTES',
    'DATABASE_FILE_STORAGE_MAX_BYTES',
    'DATABASE_STORAGE_SAFE_LIMIT_BYTES',
    'DATABASE_STORAGE_RESERVE_BYTES',
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    DATABASE_FILE_STORAGE_MAX_FILE_BYTES: String(10 * 1024 * 1024),
    DATABASE_FILE_STORAGE_MAX_BYTES: '100000',
    DATABASE_STORAGE_SAFE_LIMIT_BYTES: '200000',
    DATABASE_STORAGE_RESERVE_BYTES: '1000',
    ...values,
  });
  return () => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };
};

const capacityClient = ({ storedBytes = '0', databaseBytes = '100' } = {}) => {
  const statements = [];
  return {
    statements,
    async query(sql, values = []) {
      statements.push({ sql, values });
      if (/pg_advisory_xact_lock/.test(sql)) return { rows: [], rowCount: 1 };
      if (/SUM\(file_size\)/.test(sql)) return { rows: [{ stored_bytes: storedBytes }], rowCount: 1 };
      if (/pg_database_size/.test(sql)) return { rows: [{ database_bytes: databaseBytes }], rowCount: 1 };
      if (/INSERT INTO public\.stored_files/.test(sql)) {
        return {
          rows: [{
            id: 17, school_id: values[0], original_name: values[2], mime_type: values[3],
            file_size: values[4], sha256: values[5], uploaded_by: values[6], created_at: new Date(),
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    },
  };
};

test('storeFile validates, checks both configured limits, and stores the original bytes with a SHA-256 digest', async () => {
  const restore = setCapacity();
  const client = capacityClient();
  try {
    const stored = await storage.storeFile({
      client,
      schoolId: 3,
      uploadedBy: 22,
      file: { originalname: 'notes.png', buffer: png },
    });
    const insert = client.statements.find(({ sql }) => /INSERT INTO public\.stored_files/.test(sql));
    assert.equal(stored.id, 17);
    assert.equal(insert.values[1].equals(png), true);
    assert.equal(stored.file_size, png.length);
    assert.equal(stored.sha256, crypto.createHash('sha256').update(png).digest('hex'));
    assert.ok(client.statements.some(({ sql }) => /pg_advisory_xact_lock/.test(sql)));
    assert.ok(client.statements.some(({ sql }) => /pg_database_size/.test(sql)));
  } finally { restore(); }
});

test('storeFile blocks uploads when either the file budget or safe database cap would be exceeded', async () => {
  const restore = setCapacity({ DATABASE_FILE_STORAGE_MAX_BYTES: '10' });
  const client = capacityClient({ storedBytes: '3' });
  try {
    await assert.rejects(
      storage.storeFile({
        client, schoolId: 3, uploadedBy: 22,
        file: { originalname: 'notes.png', buffer: png },
      }),
      { status: 507, publicMessage: /storage is full/i }
    );
    assert.equal(client.statements.some(({ sql }) => /INSERT INTO public\.stored_files/.test(sql)), false);
  } finally { restore(); }
});

test('storeFile fails closed when storage limits have not been configured', async () => {
  const restore = setCapacity({
    DATABASE_FILE_STORAGE_MAX_BYTES: '',
    DATABASE_STORAGE_SAFE_LIMIT_BYTES: '',
  });
  try {
    await assert.rejects(
      storage.storeFile({
        client: capacityClient(), schoolId: 3, uploadedBy: 22,
        file: { originalname: 'notes.png', buffer: png },
      }),
      { status: 503 }
    );
  } finally { restore(); }
});

test('storeFile rejects extension and signature mismatches before querying capacity', async () => {
  const restore = setCapacity();
  const client = capacityClient();
  try {
    await assert.rejects(
      storage.storeFile({
        client, schoolId: 3, uploadedBy: 22,
        file: { originalname: 'notes.pdf', buffer: png },
      }),
      { status: 415 }
    );
    assert.equal(client.statements.length, 0);
  } finally { restore(); }
});

test('getFile verifies stored bytes and streamFile yields bounded identical chunks', async () => {
  const checksum = crypto.createHash('sha256').update(png).digest('hex');
  const fileRow = {
    id: 17, school_id: 3, file_data: png, original_name: 'notes.png',
    mime_type: 'image/png', file_size: png.length, sha256: checksum, uploaded_by: 22,
  };
  const fileClient = {
    async query() { return { rows: [fileRow], rowCount: 1 }; },
  };
  const file = await storage.getFile({ fileId: 17, schoolId: 3, client: fileClient });
  assert.equal(file.file_data.equals(png), true);
  assert.equal(await storage.verifyChecksum({ fileId: 17, schoolId: 3, expectedChecksum: checksum, client: fileClient }), true);
  assert.equal(await storage.verifyChecksum({ fileId: 17, schoolId: 3, expectedChecksum: '0'.repeat(64), client: fileClient }), false);

  const originalConnect = pool.connect;
  let released = false;
  let streamed = png;
  pool.connect = async () => ({
    async query() { return { rows: [{ ...fileRow, file_data: streamed }], rowCount: 1 }; },
    release() { released = true; },
  });
  try {
    const chunks = [];
    for await (const chunk of storage.streamFile({ fileId: 17, schoolId: 3, chunkSize: 3 })) {
      assert.equal(released, true);
      chunks.push(chunk);
    }
    assert.equal(Buffer.concat(chunks).equals(png), true);
    assert.ok(chunks.every((chunk) => chunk.length <= 3));
    released = false;
    streamed = Buffer.alloc(png.length, 1);
    await assert.rejects(async () => {
      for await (const chunk of storage.streamFile({ fileId: 17, schoolId: 3, chunkSize: 3 })) chunks.push(chunk);
    }, /size or SHA-256 integrity check/);
    assert.equal(released, true);
  } finally { pool.connect = originalConnect; }
});

test('deleteFile removes the authorized association and stored bytes in one transaction', async () => {
  const originalConnect = pool.connect;
  const statements = [];
  pool.connect = async () => ({
    async query(sql) {
      statements.push(sql);
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (/SELECT stored_file_id FROM public\.assignment_submission_files/.test(sql)) {
        return { rows: [{ stored_file_id: 17 }], rowCount: 1 };
      }
      if (/DELETE FROM public\.assignment_submission_files/.test(sql)) return { rows: [], rowCount: 1 };
      if (/DELETE FROM public\.stored_files/.test(sql)) return { rows: [{ id: 17 }], rowCount: 1 };
      throw new Error('Unexpected delete query.');
    },
    release() {},
  });
  try {
    assert.equal(await storage.deleteFile({
      fileId: 17, schoolId: 3, associationType: 'assignment_submission_files', associationId: 48,
    }), true);
    assert.equal(statements[0], 'BEGIN');
    assert.match(statements[1], /FOR UPDATE/);
    assert.match(statements[2], /DELETE FROM public\.assignment_submission_files/);
    assert.match(statements[3], /DELETE FROM public\.stored_files/);
    assert.equal(statements[4], 'COMMIT');
  } finally { pool.connect = originalConnect; }
});
