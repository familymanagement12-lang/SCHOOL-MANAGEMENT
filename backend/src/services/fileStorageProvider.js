const databaseFileStorage = require('./databaseFileStorage');
const assignmentStorage = require('./assignmentStorage');
const neonObjectStorage = require('./neonObjectStorage');
const storageReconciliation = require('./storageReconciliation');

const PROVIDERS = Object.freeze({
  database: 'database',
  s3: 's3',
  neon: 'neon',
});
const S3_KEY_RESOURCES = new Set([
  'learning-materials',
  'assignments',
  'assignment-submissions',
]);
const S3_KEY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const getProvider = () => {
  const provider = String(process.env.FILE_STORAGE_PROVIDER || 'database').trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(PROVIDERS, provider)) {
    const error = new Error(`Unsupported file-storage provider: ${provider}`);
    error.status = 503;
    error.publicMessage = 'File storage is temporarily unavailable. Contact the school administrator.';
    throw error;
  }
  return provider;
};

const validateExternalKey = ({ storageKey, schoolId, resource, resourceId, kind }) => {
  if (typeof storageKey !== 'string' || storageKey.length > 1024) {
    throw Object.assign(new Error('Invalid storage object key.'), { status: 400 });
  }
  if (storageKey.includes('\0') || storageKey.includes('\\') || /(^|\/)\.{1,2}(\/|$)/.test(storageKey)) {
    throw Object.assign(new Error('Invalid storage object key.'), { status: 400 });
  }
  if (storageKey.startsWith('neon/')) {
    const parsed = neonObjectStorage.parseObjectKey(storageKey, schoolId);
    if (resource && parsed.resource !== resource) {
      throw Object.assign(new Error('Storage object key does not match the requested resource.'), { status: 403 });
    }
    if (resourceId && parsed.resourceId !== Number(resourceId)) {
      throw Object.assign(new Error('Storage object key does not match the requested record.'), { status: 403 });
    }
    if (kind && parsed.kind !== kind) {
      throw Object.assign(new Error('Storage object key does not match the requested file category.'), { status: 403 });
    }
  } else if (/^school\/\d+\//.test(storageKey)) {
    const parts = storageKey.split('/');
    const keySchool = Number(parts[1]);
    if (keySchool !== Number(schoolId)) {
      throw Object.assign(new Error('Storage object key does not match the authenticated school.'), { status: 403 });
    }
    if (parts.length !== 6
        || !S3_KEY_RESOURCES.has(parts[2])
        || !/^[1-9]\d*$/.test(parts[3])
        || !S3_KEY_UUID.test(parts[5])) {
      throw Object.assign(new Error('Invalid S3 storage object key.'), { status: 400 });
    }
    if (resource && parts[2] !== resource) {
      throw Object.assign(new Error('Storage object key does not match the requested resource.'), { status: 403 });
    }
    if (resourceId && Number(parts[3]) !== Number(resourceId)) {
      throw Object.assign(new Error('Storage object key does not match the requested record.'), { status: 403 });
    }
    const expectedKind = resource === 'assignment-submissions'
      && /^submission-\d+$/.test(String(kind || ''))
      ? 'submission'
      : kind;
    if (expectedKind && parts[4] !== expectedKind) {
      throw Object.assign(new Error('Storage object key does not match the requested file category.'), { status: 403 });
    }
  } else {
    throw Object.assign(new Error('Unsupported or legacy storage object key.'), { status: 400 });
  }
};

const storeFile = async ({ pool, client, schoolId, uploadedBy, file, assignmentId, submissionId, resource, kind }) => {
  const provider = getProvider();
  if (provider === PROVIDERS.database) {
    const stored = await databaseFileStorage.storeFile({ client, schoolId, uploadedBy, file });
    return { provider, stored_file_id: stored.id };
  }
  if (provider === PROVIDERS.neon) {
    if (!pool) throw new TypeError('Neon uploads require a PostgreSQL pool for durable reconciliation.');
    const stored = await neonObjectStorage.putPrivateFile({
      pool, schoolId, assignmentId, resource, kind, submissionId, file, client,
    });
    try {
      await storageReconciliation.markObjectAvailable({
        client, provider, schoolId, objectKey: stored.storage_key,
      });
    } catch (error) {
      error.storageCleanupRecord = {
        provider,
        storageKey: stored.storage_key,
        resource,
        resourceId: Number(assignmentId),
        kind: submissionId ? `submission-${submissionId}` : kind,
      };
      throw error;
    }
    return { provider, ...stored };
  }
  const stored = await assignmentStorage.putPrivateFile({
    pool, schoolId, assignmentId, resource, kind, file, client,
  });
  try {
    await storageReconciliation.markObjectAvailable({
      client, provider, schoolId, objectKey: stored.storage_key,
    });
  } catch (error) {
    error.storageCleanupRecord = {
      provider,
      storageKey: stored.storage_key,
      resource,
      resourceId: Number(assignmentId),
      kind: resource === 'assignment-submissions' ? 'submission' : kind,
    };
    throw error;
  }
  return { provider, ...stored };
};

const getFileStream = async ({
  fileId, storageKey, schoolId, expectedSize, expectedChecksum, resource, resourceId, kind,
}) => {
  if (fileId) {
    return databaseFileStorage.streamFile({ fileId, schoolId });
  }
  if (typeof storageKey !== 'string' || !storageKey) return null;
  validateExternalKey({ storageKey, schoolId, resource, resourceId, kind });
  if (storageKey.startsWith('neon/')) {
    const stored = await neonObjectStorage.getPrivateFile({
      storageKey, schoolId, expectedSize, expectedChecksum,
    });
    return stored.Body;
  }
  const stored = await assignmentStorage.getPrivateFile(storageKey);
  return stored.Body;
};

const deleteFile = async ({ storageKey, schoolId, resource, resourceId, kind, signal }) => {
  if (!storageKey) return false;
  validateExternalKey({ storageKey, schoolId, resource, resourceId, kind });
  if (storageKey.startsWith('neon/')) {
    await neonObjectStorage.deletePrivateFile(storageKey, schoolId, { signal });
    return true;
  }
  await assignmentStorage.deletePrivateFile(storageKey, { signal });
  return true;
};

const cleanupFailedUpload = async ({ pool, schoolId, objects }) => storageReconciliation.cleanupAfterTransactionFailure({
  pool,
  schoolId,
  objects,
  deleteObject: async (record, signal) => deleteFile({
    storageKey: record.objectKey,
    schoolId: record.schoolId,
    resource: record.resource,
    resourceId: record.resourceId,
    kind: record.kind,
    signal,
  }),
});

const getStorageUsage = ({ schoolId, client }) => (
  databaseFileStorage.getStorageUsage({ schoolId, client })
);

module.exports = {
  PROVIDERS,
  getProvider,
  storeFile,
  getFileStream,
  deleteFile,
  cleanupFailedUpload,
  getStorageUsage,
};
