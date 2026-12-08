const test = require('node:test');
const assert = require('node:assert/strict');
const { validateRuntimeConfig, isHttpsEndpoint } = require('./runtimeConfig');

const production = {
  NODE_ENV: 'production',
  APP_DATABASE_URL: 'postgresql://app:secret@db.example.test/school',
  JWT_SECRET: 'a'.repeat(48),
  CORS_ORIGIN: 'https://school.example.test',
  FRONTEND_URL: 'https://school.example.test',
  LEARNING_FILES_BUCKET: 'mccarthy-learning-files',
  AWS_REGION: 'us-east-1',
  DATABASE_FILE_STORAGE_MAX_FILE_BYTES: String(10 * 1024 * 1024),
  DATABASE_FILE_STORAGE_MAX_BYTES: String(10 * 1024 * 1024 * 40),
  DATABASE_STORAGE_SAFE_LIMIT_BYTES: String(1024 * 1024 * 1024),
  DATABASE_STORAGE_RESERVE_BYTES: String(256 * 1024 * 1024),
};

test('production runtime requires explicit HTTPS origins and private file storage settings', () => {
  assert.equal(validateRuntimeConfig(production), true);
  assert.throws(() => validateRuntimeConfig({ ...production, CORS_ORIGIN: '*' }), /explicit HTTPS origins/);
  assert.throws(() => validateRuntimeConfig({ ...production, FRONTEND_URL: 'http://school.example.test' }), /HTTPS origin/);
  assert.throws(() => validateRuntimeConfig({ ...production, FILE_STORAGE_PROVIDER: 's3', LEARNING_FILES_BUCKET: '' }), /LEARNING_FILES_BUCKET/);
  assert.throws(() => validateRuntimeConfig({ ...production, FILE_STORAGE_PROVIDER: 's3', AWS_REGION: '' }), /AWS_REGION/);
  assert.throws(() => validateRuntimeConfig({ ...production, FILE_STORAGE_PROVIDER: 's3', LEARNING_FILES_ENDPOINT: 'http://storage.example.test' }), /must use HTTPS/);
  assert.throws(() => validateRuntimeConfig({ ...production, DATABASE_FILE_STORAGE_MAX_BYTES: '' }), /DATABASE_FILE_STORAGE_MAX_BYTES/);
  assert.throws(() => validateRuntimeConfig({ ...production, DATABASE_STORAGE_RESERVE_BYTES: '-1' }), /DATABASE_STORAGE_RESERVE_BYTES/);
  assert.throws(() => validateRuntimeConfig({
    ...production, DATABASE_FILE_STORAGE_MAX_FILE_BYTES: String(500 * 1024 * 1024),
  }), /cannot exceed/);
  assert.throws(() => validateRuntimeConfig({
    ...production, DATABASE_FILE_STORAGE_MAX_BYTES: String(800 * 1024 * 1024),
  }), /plus DATABASE_STORAGE_RESERVE_BYTES/);
});

test('runtime configuration preserves explicit APP_DATABASE_URL and JWT requirements', () => {
  assert.equal(validateRuntimeConfig({
    NODE_ENV: 'development',
    APP_DATABASE_URL: 'postgresql://app:secret@db.example.test/school',
    JWT_SECRET: 'a'.repeat(48),
  }), true);
  assert.throws(() => validateRuntimeConfig({ ...production, APP_DATABASE_URL: '', DATABASE_URL: production.APP_DATABASE_URL }), /APP_DATABASE_URL is required/);
  assert.throws(() => validateRuntimeConfig({ ...production, JWT_SECRET: 'short' }), /32 characters/);
});

test('Neon provider requires private bucket, endpoint, region and credentials', () => {
  const neon = {
    ...production,
    FILE_STORAGE_PROVIDER: 'neon',
    LEARNING_FILES_BUCKET: 'uploads',
    AWS_ENDPOINT_URL_S3: 'https://br-example.storage.c-2.us-east-2.aws.neon.tech',
    AWS_ACCESS_KEY_ID: 'nak_test',
    AWS_SECRET_ACCESS_KEY: 'nsk_test',
  };
  assert.equal(validateRuntimeConfig(neon), true);
  assert.throws(() => validateRuntimeConfig({ ...neon, AWS_ENDPOINT_URL_S3: '' }), /AWS_ENDPOINT_URL_S3/);
  assert.throws(() => validateRuntimeConfig({ ...neon, AWS_ACCESS_KEY_ID: '' }), /Neon Object Storage credentials/);
  assert.throws(() => validateRuntimeConfig({ ...neon, AWS_ENDPOINT_URL_S3: 'http://storage.example.test' }), /must be an HTTPS origin/);
  assert.throws(() => validateRuntimeConfig({
    ...neon, NODE_ENV: 'development', AWS_ENDPOINT_URL_S3: 'https://user:password@storage.example.test',
  }), /without embedded credentials/);
  assert.throws(() => validateRuntimeConfig({
    ...neon, NODE_ENV: 'development', AWS_ENDPOINT_URL_S3: 'https:///missing-host',
  }), /without embedded credentials/);
  assert.throws(() => validateRuntimeConfig({
    ...neon, NODE_ENV: 'development', AWS_ENDPOINT_URL_S3: 'https://storage.example.test/path',
  }), /without embedded credentials/);
});

test('Neon endpoint validator accepts only credential-free HTTPS origins', () => {
  assert.equal(isHttpsEndpoint('https://storage.example.test'), true);
  assert.equal(isHttpsEndpoint('https://storage.example.test/'), true);
  for (const endpoint of [
    'http://storage.example.test',
    'ftp://storage.example.test',
    'https://user:password@storage.example.test',
    'https:///missing-host',
    'https://storage.example.test/path',
    'https://storage.example.test?token=secret',
    'https://storage.example.test#fragment',
    'not a URL',
  ]) {
    assert.equal(isHttpsEndpoint(endpoint), false, endpoint);
  }
});
