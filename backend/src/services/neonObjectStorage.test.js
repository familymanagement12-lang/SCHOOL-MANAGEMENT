const test = require('node:test');
const assert = require('node:assert/strict');
const storage = require('./neonObjectStorage');

const onePixelPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lKQAAAAASUVORK5CYII=',
  'base64'
);

test('Neon adapter uploads, downloads, lists, and deletes through the Files SDK', async () => {
  const previousBucket = process.env.LEARNING_FILES_BUCKET;
  process.env.LEARNING_FILES_BUCKET = 'uploads';
  let uploadedKey;
  let deletedKey;
  let downloadedKey;
  const mockFiles = {
    async upload(key, body, options) {
      uploadedKey = key;
      assert.equal(body.equals(onePixelPng), true);
      assert.equal(options.contentType, 'image/png');
      assert.match(options.metadata.sha256, /^[0-9a-f]{64}$/);
      return { key, size: body.length, contentType: options.contentType };
    },
    async list() {
      return { items: [{ key: uploadedKey, size: onePixelPng.length, contentType: 'image/png' }] };
    },
    async download(key) {
      downloadedKey = key;
      const { Readable } = require('stream');
      return {
        size: onePixelPng.length,
        contentType: 'image/png',
        stream: () => Readable.from(onePixelPng),
        arrayBuffer: async () => onePixelPng.buffer.slice(onePixelPng.byteOffset, onePixelPng.byteOffset + onePixelPng.byteLength),
      };
    },
    async delete(key) {
      deletedKey = key;
    },
  };
  storage.__setFilesLoaderForTests(async () => ({
    Files: class MockFiles {
      constructor() { return mockFiles; }
    },
    neon: () => ({ bucket: 'uploads' }),
  }));
  try {
    const uploaded = await storage.putPrivateFile({
      schoolId: 3,
      assignmentId: 44,
      resource: 'learning-materials',
      kind: 'resource',
      file: { originalname: 'notes.png', buffer: onePixelPng },
      client: { async query() {} },
    });

    test('Neon download rejects wrong size and wrong checksum and preserves legacy compatibility', async () => {
      const { Readable } = require('stream');
      const content = Buffer.from('trusted content');
      const sha = require('crypto').createHash('sha256').update(content).digest('hex');
      const key = `neon/school/3/assignments/44/attachment/${sha}`;

      await assert.rejects(
        storage.verifyDownloadedFile({
          storageKey: key,
          schoolId: 3,
          expectedSize: content.length + 1,
          stream: Readable.from(content),
        }),
        { status: 422 }
      );
      await assert.rejects(
        storage.verifyDownloadedFile({
          storageKey: `neon/school/3/assignments/44/attachment/${'0'.repeat(64)}`,
          schoolId: 3,
          expectedSize: content.length,
          stream: Readable.from(content),
        }),
        { status: 422 }
      );
      await assert.rejects(
        storage.verifyDownloadedFile({
          storageKey: key,
          schoolId: 3,
          expectedSize: content.length,
          expectedChecksum: '0'.repeat(64),
          stream: Readable.from(content),
        }),
        { status: 422 }
      );
      const legacyKey = 'neon/school/3/assignments/44/attachment/12345678-1234-4234-8234-123456789abc';
      const legacyStream = await storage.verifyDownloadedFile({
        storageKey: legacyKey,
        schoolId: 3,
        expectedSize: content.length,
        stream: Readable.from(content),
      });
      const chunks = [];
      for await (const chunk of legacyStream) chunks.push(chunk);
      assert.equal(Buffer.concat(chunks).toString(), content.toString());
    });

    test('Neon upload retries retryable failures and does not retry permanent failures', async () => {
      const previousBucket = process.env.LEARNING_FILES_BUCKET;
      process.env.LEARNING_FILES_BUCKET = 'uploads';
      const content = onePixelPng;
      let retryAttempts = 0;
      storage.__setFilesLoaderForTests(async () => ({
        Files: class MockFiles {
          async upload() {
            retryAttempts += 1;
            if (retryAttempts === 1) {
              const error = new Error('temporary failure');
              error.statusCode = 503;
              throw error;
            }
            return { key: 'ok', size: content.length };
          }
          async download() { throw new Error('not used'); }
          async delete() {}
        },
        neon: () => ({ bucket: 'uploads' }),
      }));
      try {
        const uploaded = await storage.putPrivateFile({
          schoolId: 3,
          assignmentId: 44,
          resource: 'assignments',
          kind: 'attachment',
          file: { originalname: 'retry.png', buffer: content },
          client: { async query() {} },
        });
        assert.equal(retryAttempts, 2);
        assert.match(uploaded.storage_key, /^neon\/school\/3\/assignments\/44\/attachment\//);
      } finally {
        storage.__setFilesLoaderForTests(null);
        if (previousBucket === undefined) delete process.env.LEARNING_FILES_BUCKET;
        else process.env.LEARNING_FILES_BUCKET = previousBucket;
      }

      let permanentAttempts = 0;
      process.env.LEARNING_FILES_BUCKET = 'uploads';
      storage.__setFilesLoaderForTests(async () => ({
        Files: class MockFiles {
          async upload() {
            permanentAttempts += 1;
            const error = new Error('unsupported media');
            error.status = 415;
            throw error;
          }
        },
        neon: () => ({ bucket: 'uploads' }),
      }));
      await assert.rejects(
        storage.putPrivateFile({
          schoolId: 3,
          assignmentId: 44,
          resource: 'assignments',
          kind: 'attachment',
          file: { originalname: 'retry.png', buffer: onePixelPng },
          client: { async query() {} },
        }),
        { status: 415 }
      );
      assert.equal(permanentAttempts, 1);
      storage.__setFilesLoaderForTests(null);
    });
    assert.match(
      uploaded.storage_key,
      /^neon\/school\/3\/learning-materials\/44\/resource\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[0-9a-f]{64}$/
    );
    assert.equal(storage.parseObjectKey(uploaded.storage_key, 3).sha256, uploaded.sha256);
    const downloaded = await storage.getPrivateFile({
      storageKey: uploaded.storage_key,
      schoolId: 3,
      expectedSize: onePixelPng.length,
    });
    assert.equal(downloadedKey, uploaded.storage_key);
    assert.equal(downloaded.ContentLength, onePixelPng.length);
    assert.equal(downloaded.ContentType, 'image/png');
    await storage.deletePrivateFile(uploaded.storage_key, 3);
    assert.equal(deletedKey, uploaded.storage_key);
  } finally {
    storage.__setFilesLoaderForTests(null);
    if (previousBucket === undefined) delete process.env.LEARNING_FILES_BUCKET;
    else process.env.LEARNING_FILES_BUCKET = previousBucket;
  }
});
