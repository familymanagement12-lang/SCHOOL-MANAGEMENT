const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const {
  identifySupportedFile,
  loadUploadBuffer,
  safeDisplayName,
} = require('./fileValidation');
const storageReconciliation = require('./storageReconciliation');

let filesLoader;
const UPLOAD_TIMEOUT_MS = 30000;
const MAX_UPLOAD_ATTEMPTS = 3;
const ALLOWED_RESOURCES = new Set([
  'learning-materials',
  'assignments',
  'assignment-submissions',
]);
const ALLOWED_KINDS = new Set(['resource', 'attachment']);

const withTimeout = (operation, timeoutMs = UPLOAD_TIMEOUT_MS, controller = new AbortController()) => {
  let timer;
  return Promise.race([
    operation,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const error = new Error('Neon Object Storage operation timed out.');
        error.code = 'NEON_STORAGE_TIMEOUT';
        error.statusCode = 408;
        reject(error);
      }, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
};

const isRetryableError = (error) => {
  if (error?.aborted || String(error?.code || '').toUpperCase() === 'NEON_STORAGE_TIMEOUT') return false;
  const status = Number(error?.statusCode || error?.$metadata?.httpStatusCode || error?.status || 0);
  const code = String(error?.code || error?.name || '').toUpperCase();
  return status === 0 || status === 408 || status === 429 || status >= 500
    || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'NEON_STORAGE_TIMEOUT'].includes(code);
};

const loadFilesSdk = async () => {
  if (!filesLoader) {
    filesLoader = async () => {
      const [{ Files }, { neon }] = await Promise.all([
        import('files-sdk'),
        import('files-sdk/neon'),
      ]);
      return { Files, neon };
    };
  }
  return filesLoader();
};

const getBucket = () => process.env.LEARNING_FILES_BUCKET?.trim();

const getFiles = async () => {
  if (!getBucket()) {
    const error = new Error('Neon Object Storage is not configured.');
    error.status = 503;
    error.publicMessage = 'File storage is temporarily unavailable. Contact the school administrator.';
    throw error;
  }
  const { Files, neon } = await loadFilesSdk();
  return new Files({ adapter: neon({ bucket: getBucket() }) });
};

const sha256Regex = /^[0-9a-f]{64}$/;
const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const validateSchoolId = (schoolId) => {
  if (!Number.isSafeInteger(Number(schoolId)) || Number(schoolId) <= 0) {
    const error = new Error('Invalid school object scope.');
    error.status = 400;
    throw error;
  }
  return Number(schoolId);
};

const parseObjectKey = (storageKey, schoolId) => {
  if (typeof storageKey !== 'string' || storageKey.length > 1024) {
    throw Object.assign(new Error('Invalid storage object key.'), { status: 400 });
  }
  if (storageKey.includes('\0') || storageKey.includes('\\') || /(^|\/)\.{1,2}(\/|$)/.test(storageKey)) {
    throw Object.assign(new Error('Invalid storage object key.'), { status: 400 });
  }
  const parts = storageKey.split('/');
  if (parts[0] !== 'neon' || parts[1] !== 'school') {
    throw Object.assign(new Error('Not a Neon storage object key.'), { status: 400 });
  }
  if (!/^\d+$/.test(parts[2]) || Number(parts[2]) !== validateSchoolId(schoolId)) {
    throw Object.assign(new Error('Storage object key does not match the authenticated school.'), { status: 403 });
  }
  if (!ALLOWED_RESOURCES.has(parts[3])) {
    throw Object.assign(new Error('Invalid Neon storage resource.'), { status: 400 });
  }
  if (!/^\d+$/.test(parts[4])
      || !Number.isSafeInteger(Number(parts[4]))
      || Number(parts[4]) <= 0) {
    throw Object.assign(new Error('Invalid Neon resource identifier.'), { status: 400 });
  }
  const kind = parts[5];
  const validKind = ALLOWED_KINDS.has(kind) || /^submission-\d+$/.test(kind);
  if (!validKind) {
    throw Object.assign(new Error('Invalid Neon object kind.'), { status: 400 });
  }
  if (parts.length === 8 && uuidRegex.test(parts[6]) && sha256Regex.test(parts[7])) {
    return {
      schoolId: Number(parts[2]),
      resource: parts[3],
      resourceId: Number(parts[4]),
      kind,
      nonce: parts[6],
      sha256: parts[7],
      legacy: false,
    };
  }
  if (parts.length === 7 && sha256Regex.test(parts[6])) {
    return { schoolId: Number(parts[2]), resource: parts[3], resourceId: Number(parts[4]), kind, sha256: parts[6], legacy: false };
  }
  if (parts.length === 7 && uuidRegex.test(parts[6])) {
    return { schoolId: Number(parts[2]), resource: parts[3], resourceId: Number(parts[4]), kind, sha256: null, legacy: true };
  }
  throw Object.assign(new Error('Invalid Neon storage object key.'), { status: 400 });
};

const getObjectKey = ({ schoolId, resource, assignmentId, kind, submissionId, sha256, nonce = crypto.randomUUID() }) => {
  validateSchoolId(schoolId);
  if (!ALLOWED_RESOURCES.has(resource)) throw new TypeError('Invalid Neon resource.');
  if (!Number.isSafeInteger(Number(assignmentId)) || Number(assignmentId) <= 0) {
    throw new TypeError('Invalid Neon resource identifier.');
  }
  if (!sha256Regex.test(sha256)) throw new TypeError('Invalid SHA-256.');
  let finalKind = kind;
  if (resource === 'assignment-submissions') {
    if (!Number.isSafeInteger(Number(submissionId)) || Number(submissionId) <= 0) {
      throw new TypeError('Invalid submission identifier.');
    }
    finalKind = `submission-${submissionId}`;
  }
  if (!ALLOWED_KINDS.has(finalKind) && !/^submission-\d+$/.test(finalKind)) {
    throw new TypeError('Invalid Neon object kind.');
  }
  if (!uuidRegex.test(nonce)) throw new TypeError('Invalid Neon object nonce.');
  return `neon/school/${Number(schoolId)}/${resource}/${Number(assignmentId)}/${finalKind}/${nonce}/${sha256}`;
};

const putPrivateFile = async ({ pool, schoolId, assignmentId, resource = 'assignments', kind, submissionId, file, client }) => {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('putPrivateFile requires a PostgreSQL transaction client.');
  }
  const buffer = await loadUploadBuffer(file);
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw Object.assign(new Error('Choose a non-empty file.'), { status: 400 });
  }
  const validated = await identifySupportedFile({ ...file, buffer });
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const key = getObjectKey({ schoolId, resource, assignmentId, kind, submissionId, sha256 });
  const parsedKey = parseObjectKey(key, schoolId);
  if (pool) {
    const intentRecorded = await storageReconciliation.recordUploadIntent({
      pool,
      record: {
        provider: 'neon',
        schoolId: Number(schoolId),
        objectKey: key,
        resource,
        resourceId: Number(assignmentId),
        kind: parsedKey.kind,
      },
    });
    if (!intentRecorded) {
      throw Object.assign(new Error('Neon storage requires durable upload reconciliation before accepting uploads.'), {
        status: 503,
        publicMessage: 'File storage is temporarily unavailable. Contact the school administrator.',
      });
    }
  }
  await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [184731, key]);
  const files = await getFiles();

  let lastError;
  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt += 1) {
    try {
      const controller = new AbortController();
      await withTimeout(files.upload(key, buffer, {
        contentType: validated.contentType,
        metadata: { sha256 },
        signal: controller.signal,
        timeout: UPLOAD_TIMEOUT_MS,
      }), UPLOAD_TIMEOUT_MS, controller);
      return {
        storage_key: key,
        original_name: safeDisplayName(file.originalname),
        content_type: validated.contentType,
        file_size: buffer.length,
        sha256,
      };
    } catch (error) {
      lastError = error;
      if (error.status === 400 || error.status === 403 || error.status === 415 || !isRetryableError(error)) break;
    }
  }

  lastError.storageCleanupRecord = {
    provider: 'neon',
    storageKey: key,
    resource,
    resourceId: Number(assignmentId),
    kind: submissionId ? `submission-${submissionId}` : kind,
  };
  console.error('[neon-object-storage] upload failed', {
    provider: 'neon',
    schoolId: Number(schoolId),
    resource,
    resourceId: Number(assignmentId),
    kind: submissionId ? `submission-${submissionId}` : kind,
    reason: String(lastError?.code || lastError?.name || 'upload_failed').slice(0, 120),
  });
  throw lastError;
};

const verifyDownloadedFile = async ({ storageKey, schoolId, expectedSize, expectedChecksum, stream }) => {
  const key = parseObjectKey(storageKey, schoolId);
  const tempPath = path.join(os.tmpdir(), `neon-file-${crypto.randomUUID()}`);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  try {
    let source = stream;
    if (typeof Readable.fromWeb === 'function' && !(source instanceof Readable) && typeof source.getReader === 'function') {
      source = Readable.fromWeb(source);
    }
    if (!(source instanceof Readable)) throw new Error('Neon download did not provide a readable stream.');

    const verifyingStream = new (require('stream').Transform)({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    const writeStream = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
    const controller = new AbortController();
    await withTimeout(
      pipeline(source, verifyingStream, writeStream, { signal: controller.signal }),
      UPLOAD_TIMEOUT_MS,
      controller
    );
    if (Number.isSafeInteger(Number(expectedSize)) && bytes !== Number(expectedSize)) {
      throw Object.assign(new Error('Stored Neon file size verification failed.'), { status: 422 });
    }
    const actualSha = hash.digest('hex');
    if (!key.legacy && actualSha !== key.sha256) {
      throw Object.assign(new Error('Stored Neon file checksum verification failed.'), { status: 422 });
    }
    if (expectedChecksum && actualSha !== String(expectedChecksum).toLowerCase()) {
      throw Object.assign(new Error('Stored Neon file checksum verification failed.'), { status: 422 });
    }
    const output = fs.createReadStream(tempPath);
    output.once('close', () => { void removeTemporaryFile(tempPath); });
    output.once('error', () => { void removeTemporaryFile(tempPath); });
    return output;
  } catch (error) {
    await removeTemporaryFile(tempPath);
    throw error;
  }
};

const removeTemporaryFile = async (tempPath) => {
  try {
    await fs.promises.unlink(tempPath);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('[neon-object-storage] temporary download cleanup failed', {
        reason: String(error.code || error.name || 'unknown_error').slice(0, 120),
      });
    }
  }
};

const getPrivateFile = async ({ storageKey, schoolId, expectedSize, expectedChecksum }) => {
  parseObjectKey(storageKey, schoolId);
  const files = await getFiles();
  const controller = new AbortController();
  const stored = await withTimeout(
    files.download(storageKey, { signal: controller.signal, timeout: UPLOAD_TIMEOUT_MS }),
    UPLOAD_TIMEOUT_MS,
    controller
  );
  const stream = stored.stream ? stored.stream() : stored;
  const verifiedStream = await verifyDownloadedFile({
    storageKey,
    schoolId,
    expectedSize,
    expectedChecksum,
    stream,
  });
  return {
    Body: verifiedStream,
    ContentLength: expectedSize || stored.size,
    ContentType: stored.contentType,
  };
};

const deletePrivateFile = async (storageKey, schoolId, { signal } = {}) => {
  parseObjectKey(storageKey, schoolId);
  const files = await getFiles();
  const controller = new AbortController();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', () => controller.abort(), { once: true });
  await withTimeout(
    files.delete(storageKey, { signal: controller.signal, timeout: UPLOAD_TIMEOUT_MS }),
    UPLOAD_TIMEOUT_MS,
    controller
  );
};

const __setFilesLoaderForTests = (loader) => {
  filesLoader = loader || null;
};

module.exports = {
  putPrivateFile,
  getPrivateFile,
  deletePrivateFile,
  parseObjectKey,
  verifyDownloadedFile,
  __setFilesLoaderForTests,
};
