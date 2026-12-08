const crypto = require('crypto');
const { Readable } = require('stream');
const pool = require('../config/db');
const {
  MAX_FILE_BYTES,
  identifySupportedFile,
  loadUploadBuffer,
  safeDisplayName,
} = require('./fileValidation');

const STORAGE_LOCK_CLASS = 184731;
const STORAGE_LOCK_OBJECT = 912;
const STREAM_CHUNK_BYTES = 1024 * 1024;
const FILE_ASSOCIATIONS = Object.freeze({
  learning_material_files: 'learning_material_files',
  assignment_attachments: 'assignment_attachments',
  assignment_submission_files: 'assignment_submission_files',
});

const positiveBytes = (value) => {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const nonNegativeBytes = (value) => {
  if (value === undefined || value === null || String(value).trim() === '') return 0;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

const getStorageLimits = () => ({
  maxFileBytes: MAX_FILE_BYTES,
  maxStoredFileBytes: positiveBytes(process.env.DATABASE_FILE_STORAGE_MAX_BYTES),
  safeDatabaseBytes: positiveBytes(process.env.DATABASE_STORAGE_SAFE_LIMIT_BYTES),
  reserveBytes: nonNegativeBytes(process.env.DATABASE_STORAGE_RESERVE_BYTES),
});

const storageError = (status, message, publicMessage = message) => Object.assign(new Error(message), {
  status,
  publicMessage,
});

const digest = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

const prepareUpload = async (file) => {
  const buffer = await loadUploadBuffer(file);
  if (!buffer?.length) throw Object.assign(new Error('Choose a non-empty file.'), { status: 400 });
  if (buffer.length > MAX_FILE_BYTES) {
    throw Object.assign(new Error(`Each file must be ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))} MB or smaller.`), { status: 413 });
  }
  const identified = await identifySupportedFile({ ...file, buffer });
  return {
    buffer,
    mimeType: identified.contentType,
    originalName: safeDisplayName(file.originalname),
    sha256: digest(buffer),
  };
};

const assertCapacity = async (client, schoolId, incomingBytes) => {
  const limits = getStorageLimits();
  if (!limits.maxStoredFileBytes || !limits.safeDatabaseBytes || limits.reserveBytes === null) {
    throw storageError(
      503,
      'Database file-storage capacity is not configured.',
      'File uploads are temporarily unavailable. Contact the school administrator.'
    );
  }
  if (limits.maxStoredFileBytes <= 0 || limits.safeDatabaseBytes <= limits.reserveBytes) {
    throw storageError(503, 'Database file-storage capacity settings are invalid.');
  }

  await client.query('SELECT pg_advisory_xact_lock($1,$2)', [STORAGE_LOCK_CLASS, STORAGE_LOCK_OBJECT]);
  const [usage, database] = await Promise.all([
    client.query(
      'SELECT COALESCE(SUM(file_size),0)::TEXT AS stored_bytes FROM public.stored_files WHERE school_id=$1',
      [schoolId]
    ),
    client.query('SELECT pg_database_size(current_database())::TEXT AS database_bytes'),
  ]);
  const storedBytes = Number(usage.rows[0]?.stored_bytes || 0);
  const databaseBytes = Number(database.rows[0]?.database_bytes || 0);
  if (storedBytes + incomingBytes > limits.maxStoredFileBytes
      || databaseBytes + incomingBytes + limits.reserveBytes > limits.safeDatabaseBytes) {
    throw storageError(
      507,
      'Configured database file-storage capacity has been reached.',
      'File storage is full. Contact the school administrator before uploading more files.'
    );
  }
};

const storeFile = async ({ client, schoolId, uploadedBy, file }) => {
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('storeFile requires a PostgreSQL transaction client.');
  }
  if (!Number.isSafeInteger(Number(schoolId)) || Number(schoolId) <= 0
      || !Number.isSafeInteger(Number(uploadedBy)) || Number(uploadedBy) <= 0) {
    throw Object.assign(new Error('A valid school and uploader are required.'), { status: 400 });
  }
  const upload = await prepareUpload(file);
  try {
    await assertCapacity(client, Number(schoolId), upload.buffer.length);
    const result = await client.query(
      `INSERT INTO public.stored_files
        (school_id,file_data,original_name,mime_type,file_size,sha256,uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING id,school_id,original_name,mime_type,file_size,sha256,uploaded_by,created_at`,
      [Number(schoolId), upload.buffer, upload.originalName, upload.mimeType,
        upload.buffer.length, upload.sha256, Number(uploadedBy)]
    );
    return result.rows[0];
  } catch (error) {
    if (error.code === '53100' || error.code === '54000') {
      throw storageError(
        507,
        'PostgreSQL storage capacity was reached.',
        'File storage is full. Contact the school administrator before uploading more files.'
      );
    }
    throw error;
  }
};

const getFileMetadata = async ({ fileId, schoolId, client = pool }) => {
  const result = await client.query(
    `SELECT id,school_id,original_name,mime_type,file_size,sha256,uploaded_by,created_at
     FROM public.stored_files WHERE id=$1 AND school_id=$2`,
    [fileId, schoolId]
  );
  return result.rows[0] || null;
};

const getFile = async ({ fileId, schoolId, client = pool }) => {
  const result = await client.query(
    `SELECT id,school_id,file_data,original_name,mime_type,file_size,sha256,uploaded_by,created_at
     FROM public.stored_files WHERE id=$1 AND school_id=$2`,
    [fileId, schoolId]
  );
  const file = result.rows[0];
  if (!file) return null;
  const buffer = Buffer.isBuffer(file.file_data) ? file.file_data : Buffer.from(file.file_data);
  if (buffer.length !== Number(file.file_size) || digest(buffer) !== file.sha256) {
    throw storageError(500, `Stored file ${file.id} failed its size or SHA-256 integrity check.`);
  }
  return { ...file, file_data: buffer };
};

const streamFile = ({ fileId, schoolId, chunkSize = STREAM_CHUNK_BYTES }) => {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new TypeError('streamFile chunkSize must be a positive integer.');
  return Readable.from((async function* streamStoredFile() {
    const client = await pool.connect();
    let file;
    try {
      file = await getFile({ fileId, schoolId, client });
    } finally {
      client.release();
    }
    if (!file) throw storageError(404, 'Stored file was not found.', 'File not found or you are not authorized to access it.');
    for (let offset = 0; offset < file.file_data.length; offset += chunkSize) {
      yield file.file_data.subarray(offset, offset + chunkSize);
    }
  })(), { objectMode: false, highWaterMark: STREAM_CHUNK_BYTES });
};

const deleteFile = async ({ fileId, schoolId, associationType, associationId, client }) => {
  const associationTable = FILE_ASSOCIATIONS[associationType];
  if (!associationTable || !associationId) {
    throw new TypeError('deleteFile requires the authorized file association type and ID.');
  }
  const ownsClient = !client;
  const database = client || await pool.connect();
  try {
    if (ownsClient) await database.query('BEGIN');
    const association = await database.query(
      `SELECT stored_file_id FROM public.${associationTable}
       WHERE id=$1 AND school_id=$2 FOR UPDATE`,
      [associationId, schoolId]
    );
    if (!association.rowCount || String(association.rows[0].stored_file_id) !== String(fileId)) {
      if (ownsClient) await database.query('ROLLBACK');
      return false;
    }
    const removed = await database.query(
      `DELETE FROM public.${associationTable}
       WHERE id=$1 AND school_id=$2 AND stored_file_id=$3`,
      [associationId, schoolId, fileId]
    );
    if (!removed.rowCount) {
      if (ownsClient) await database.query('ROLLBACK');
      return false;
    }
    const result = await database.query(
      'DELETE FROM public.stored_files WHERE id=$1 AND school_id=$2 RETURNING id',
      [fileId, schoolId]
    );
    if (ownsClient) await database.query('COMMIT');
    return result.rowCount > 0;
  } catch (error) {
    if (ownsClient) await database.query('ROLLBACK').catch(() => undefined);
    if (error.code === '23503') {
      throw storageError(409, 'Remove the file association before deleting its stored content.');
    }
    throw error;
  } finally {
    if (ownsClient) database.release();
  }
};

const fileExists = async ({ fileId, schoolId, client = pool }) => {
  const result = await client.query(
    'SELECT 1 FROM public.stored_files WHERE id=$1 AND school_id=$2',
    [fileId, schoolId]
  );
  return result.rowCount > 0;
};

const verifyChecksum = async ({ fileId, schoolId, expectedChecksum, client = pool }) => {
  const file = await getFile({ fileId, schoolId, client });
  if (!file) return false;
  return !expectedChecksum || file.sha256 === String(expectedChecksum).toLowerCase();
};

const getStorageUsage = async ({ schoolId, client = pool }) => {
  const [usage, database] = await Promise.all([
    client.query(
      `SELECT COUNT(*)::TEXT AS file_count,COALESCE(SUM(file_size),0)::TEXT AS stored_file_bytes
       FROM public.stored_files WHERE school_id=$1`,
      [schoolId]
    ),
    client.query('SELECT pg_database_size(current_database())::TEXT AS database_bytes'),
  ]);
  const limits = getStorageLimits();
  return {
    file_count: Number(usage.rows[0]?.file_count || 0),
    stored_file_bytes: Number(usage.rows[0]?.stored_file_bytes || 0),
    database_bytes: Number(database.rows[0]?.database_bytes || 0),
    max_file_bytes: limits.maxFileBytes,
    max_stored_file_bytes: limits.maxStoredFileBytes,
    safe_database_bytes: limits.safeDatabaseBytes,
    reserve_bytes: limits.reserveBytes,
  };
};

module.exports = {
  storeFile,
  getFile,
  streamFile,
  deleteFile,
  getFileMetadata,
  fileExists,
  verifyChecksum,
  getStorageUsage,
  getStorageLimits,
  prepareUpload,
  FILE_ASSOCIATIONS,
};
