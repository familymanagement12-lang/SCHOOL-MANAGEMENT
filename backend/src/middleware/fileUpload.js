const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const multer = require('multer');
const { MAX_FILE_BYTES, MAX_FILES_PER_UPLOAD } = require('../services/fileValidation');

const removeTemporaryFiles = (files = []) => {
  for (const file of files) {
    if (!file?.path) continue;
    fs.promises.unlink(file.path).catch((error) => {
      if (error.code !== 'ENOENT') console.error('Failed to remove a temporary upload file:', error.message);
    });
  }
};

const createFileUploadMiddleware = () => {
  const upload = multer({
    storage: multer.diskStorage({
      destination: os.tmpdir(),
      filename: (_req, _file, callback) => callback(null, `school-file-${crypto.randomUUID()}`),
    }),
    limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES_PER_UPLOAD, fields: 10, parts: 20 },
  });

  return (req, res, next) => upload.array('files', MAX_FILES_PER_UPLOAD)(req, res, (error) => {
    if (error) {
      removeTemporaryFiles(req.files);
      if (error instanceof multer.MulterError) {
        return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
          message: error.code === 'LIMIT_FILE_SIZE'
            ? `Each file must be ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))} MB or smaller.`
            : `Upload no more than ${MAX_FILES_PER_UPLOAD} files in one request.`,
        });
      }
      return next(error);
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      removeTemporaryFiles(req.files);
    };
    res.once('finish', cleanup);
    res.once('close', cleanup);
    next();
  });
};

module.exports = { createFileUploadMiddleware, removeTemporaryFiles };
