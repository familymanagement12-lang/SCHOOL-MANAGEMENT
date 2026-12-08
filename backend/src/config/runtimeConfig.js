const isHttpsOrigin = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value.replace(/\/$/,'');
  } catch { return false; }
};

const isHttpsEndpoint = (value) => {
  if (typeof value !== 'string' || value.trim() !== value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:'
      && Boolean(url.hostname)
      && !url.username
      && !url.password
      && !url.search
      && !url.hash
      && (url.pathname === '/' || url.pathname === '')
      && (value === url.origin || value === `${url.origin}/`);
  } catch { return false; }
};

const parseBytes = (value, { allowZero = false } = {}) => {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && (allowZero ? parsed >= 0 : parsed > 0) ? parsed : null;
};

function validateRuntimeConfig(env = process.env) {
  if (!env.APP_DATABASE_URL) throw new Error('APP_DATABASE_URL is required. The API never uses migration or owner credentials.');
  let databaseUrl;
  try { databaseUrl = new URL(env.APP_DATABASE_URL); } catch { throw new Error('APP_DATABASE_URL must be a valid PostgreSQL URL.'); }
  if (!['postgres:','postgresql:'].includes(databaseUrl.protocol)) {
    throw new Error('APP_DATABASE_URL must use PostgreSQL.');
  }
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must be configured with at least 32 characters.');
  }
  const fileStorageProvider = String(env.FILE_STORAGE_PROVIDER || 'database').trim().toLowerCase();
  if (fileStorageProvider === 'neon') {
    if (!env.LEARNING_FILES_BUCKET?.trim()) {
      throw new Error('LEARNING_FILES_BUCKET is required when FILE_STORAGE_PROVIDER=neon.');
    }
    if (!env.AWS_ENDPOINT_URL_S3?.trim()) {
      throw new Error('AWS_ENDPOINT_URL_S3 is required when FILE_STORAGE_PROVIDER=neon.');
    }
    if (!isHttpsEndpoint(env.AWS_ENDPOINT_URL_S3)) {
      throw new Error('AWS_ENDPOINT_URL_S3 must be an HTTPS origin without embedded credentials.');
    }
    if (!env.AWS_REGION?.trim()) {
      throw new Error('AWS_REGION is required when FILE_STORAGE_PROVIDER=neon.');
    }
    if (!env.AWS_ACCESS_KEY_ID?.trim() || !env.AWS_SECRET_ACCESS_KEY?.trim()) {
      throw new Error('Neon Object Storage credentials are required when FILE_STORAGE_PROVIDER=neon.');
    }
  }
  if (env.NODE_ENV === 'production') {
    if (!['database','s3','neon'].includes(fileStorageProvider)) {
      throw new Error('Production FILE_STORAGE_PROVIDER must be database, s3, or neon.');
    }
    const origins = String(env.CORS_ORIGIN || '').split(',').map((value) => value.trim()).filter(Boolean);
    if (!origins.length || origins.some((origin) => !isHttpsOrigin(origin))) {
      throw new Error('Production CORS_ORIGIN must contain only explicit HTTPS origins.');
    }
    if (!env.FRONTEND_URL || !isHttpsOrigin(env.FRONTEND_URL)) {
      throw new Error('Production FRONTEND_URL must be an explicit HTTPS origin.');
    }
    if (fileStorageProvider === 's3') {
      if (!env.LEARNING_FILES_BUCKET?.trim()) {
        throw new Error('Production LEARNING_FILES_BUCKET is required when FILE_STORAGE_PROVIDER=s3.');
      }
      if (!env.AWS_REGION?.trim()) throw new Error('Production AWS_REGION is required for private learning-file storage.');
      if (env.LEARNING_FILES_ENDPOINT && !isHttpsOrigin(env.LEARNING_FILES_ENDPOINT)) {
        throw new Error('Production LEARNING_FILES_ENDPOINT must use HTTPS.');
      }
    }
    const maxFileLimitWasSet = env.DATABASE_FILE_STORAGE_MAX_FILE_BYTES !== undefined
      && String(env.DATABASE_FILE_STORAGE_MAX_FILE_BYTES).trim() !== '';
    const maxFileBytes = maxFileLimitWasSet
      ? parseBytes(env.DATABASE_FILE_STORAGE_MAX_FILE_BYTES)
      : 10 * 1024 * 1024;
    const maxStoredFileBytes = parseBytes(env.DATABASE_FILE_STORAGE_MAX_BYTES);
    const safeDatabaseBytes = parseBytes(env.DATABASE_STORAGE_SAFE_LIMIT_BYTES);
    const reserveBytes = parseBytes(env.DATABASE_STORAGE_RESERVE_BYTES, { allowZero: true });
    if (!maxFileBytes) {
      throw new Error('Production DATABASE_FILE_STORAGE_MAX_FILE_BYTES must be a positive byte limit.');
    }
    if (!maxStoredFileBytes) {
      throw new Error('Production DATABASE_FILE_STORAGE_MAX_BYTES must be a positive byte limit.');
    }
    if (!safeDatabaseBytes) {
      throw new Error('Production DATABASE_STORAGE_SAFE_LIMIT_BYTES must be a positive byte limit.');
    }
    if (reserveBytes === null) {
      throw new Error('Production DATABASE_STORAGE_RESERVE_BYTES must be a non-negative byte limit.');
    }
    if (maxFileBytes > maxStoredFileBytes) {
      throw new Error('DATABASE_FILE_STORAGE_MAX_FILE_BYTES cannot exceed DATABASE_FILE_STORAGE_MAX_BYTES.');
    }
    if (reserveBytes >= safeDatabaseBytes) {
      throw new Error('DATABASE_STORAGE_RESERVE_BYTES must be smaller than DATABASE_STORAGE_SAFE_LIMIT_BYTES.');
    }
    if (maxStoredFileBytes + reserveBytes > safeDatabaseBytes) {
      throw new Error('DATABASE_FILE_STORAGE_MAX_BYTES plus DATABASE_STORAGE_RESERVE_BYTES cannot exceed DATABASE_STORAGE_SAFE_LIMIT_BYTES.');
    }
  }
  return true;
}

module.exports = { validateRuntimeConfig, isHttpsOrigin, isHttpsEndpoint, parseBytes };
