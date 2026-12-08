const fs = require('fs/promises');
const path = require('path');
const { fileTypeFromBuffer } = require('file-type');

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = Number.isSafeInteger(Number(process.env.DATABASE_FILE_STORAGE_MAX_FILE_BYTES))
  && Number(process.env.DATABASE_FILE_STORAGE_MAX_FILE_BYTES) > 0
  ? Number(process.env.DATABASE_FILE_STORAGE_MAX_FILE_BYTES)
  : DEFAULT_MAX_FILE_BYTES;
const MAX_FILES_PER_UPLOAD = 5;
const ALLOWED_TYPES = {
  '.pdf': ['application/pdf'],
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.png': ['image/png'],
  '.doc': ['application/x-cfb', 'application/vnd.ms-office'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
};

const loadUploadBuffer = async (file) => {
  if (Buffer.isBuffer(file?.buffer)) return file.buffer;
  if (typeof file?.path === 'string') return fs.readFile(file.path);
  return null;
};

const identifySupportedFile = async (file) => {
  const buffer = Buffer.isBuffer(file?.buffer) ? file.buffer : null;
  if (!buffer || buffer.length === 0) {
    throw Object.assign(new Error('Choose a non-empty file.'), { status: 400 });
  }
  if (buffer.length > MAX_FILE_BYTES) {
    throw Object.assign(new Error(`Each file must be ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))} MB or smaller.`), { status: 413 });
  }
  const extension = path.extname(file.originalname || '').toLowerCase();
  const detected = await fileTypeFromBuffer(buffer);
  if (!ALLOWED_TYPES[extension] || !detected || !ALLOWED_TYPES[extension].includes(detected.mime)) {
    throw Object.assign(new Error('Only matching PDF, DOC, DOCX, JPG, JPEG, and PNG files are allowed.'), { status: 415 });
  }
  return { extension, contentType: detected.mime };
};

const safeDisplayName = (name) => {
  const basename = path.basename(String(name || 'upload'))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim()
    .slice(0, 180);
  return basename || 'upload';
};

module.exports = {
  DEFAULT_MAX_FILE_BYTES,
  MAX_FILE_BYTES,
  MAX_FILES_PER_UPLOAD,
  identifySupportedFile,
  loadUploadBuffer,
  safeDisplayName,
};
