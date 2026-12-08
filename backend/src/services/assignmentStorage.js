const crypto = require('crypto');
const { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } = require('@aws-sdk/client-s3');
const storageReconciliation = require('./storageReconciliation');
const {
  MAX_FILE_BYTES,
  MAX_FILES_PER_UPLOAD,
  identifySupportedFile,
  loadUploadBuffer,
  safeDisplayName,
} = require('./fileValidation');

let client;
const STORAGE_TIMEOUT_MS = 30000;

const getBucket = () => process.env.LEARNING_FILES_BUCKET?.trim();

const getClient = () => {
  if (!getBucket()) {
    const error = new Error('Private learning-file storage is not configured. Contact the school administrator.');
    error.status = 503;
    error.publicMessage = 'Private learning-file storage is not configured. Contact the school administrator.';
    throw error;
  }
  if (!client) {
    const endpoint = process.env.LEARNING_FILES_ENDPOINT?.trim();
    client = new S3Client({
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
      endpoint: endpoint || undefined,
      forcePathStyle: Boolean(endpoint),
    });
  }
  return client;
};

const putPrivateFile = async ({ pool, schoolId, assignmentId, resource = 'assignments', kind, file, client }) => {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('putPrivateFile requires a PostgreSQL transaction client.');
  }
  const buffer = await loadUploadBuffer(file);
  const { contentType } = await identifySupportedFile({ ...file, buffer });
  const key = `school/${schoolId}/${resource}/${assignmentId}/${kind}/${crypto.randomUUID()}`;
  if (pool) {
    await storageReconciliation.recordUploadIntent({
      pool,
      record: {
        provider: 's3',
        schoolId: Number(schoolId),
        objectKey: key,
        resource,
        resourceId: Number(assignmentId),
        kind: resource === 'assignment-submissions' ? 'submission' : kind,
      },
    });
  }
  await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [184731, key]);
  const controller = new AbortController();
  let timeout;
  try {
    await Promise.race([
      getClient().send(new PutObjectCommand({
      Bucket: getBucket(),
      Key: key,
      Body: buffer,
      ContentLength: buffer.length,
      ContentType: contentType,
      CacheControl: 'private, no-store, max-age=0',
      ServerSideEncryption: process.env.LEARNING_FILES_SSE || undefined,
      }), { abortSignal: controller.signal }),
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          const error = new Error('S3-compatible file upload timed out.');
          error.code = 'S3_STORAGE_TIMEOUT';
          error.statusCode = 408;
          reject(error);
        }, STORAGE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    error.storageCleanupRecord = {
      provider: 's3',
      storageKey: key,
      resource,
      resourceId: Number(assignmentId),
      kind,
    };
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  return {
    storage_key: key,
    original_name: safeDisplayName(file.originalname),
    content_type: contentType,
    file_size: buffer.length,
  };
};

const getPrivateFile = (storageKey) => getClient().send(new GetObjectCommand({
  Bucket: getBucket(),
  Key: storageKey,
}));

const deletePrivateFile = (storageKey, { signal } = {}) => getClient().send(new DeleteObjectCommand({
  Bucket: getBucket(),
  Key: storageKey,
}), signal ? { abortSignal: signal } : undefined);

module.exports = {
  MAX_FILE_BYTES,
  MAX_FILES_PER_UPLOAD,
  identifySupportedFile,
  safeDisplayName,
  putPrivateFile,
  getPrivateFile,
  deletePrivateFile,
};
