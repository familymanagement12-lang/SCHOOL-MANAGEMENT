require('dotenv').config({ path: require('path').join(__dirname, '../backend/.env') });
const crypto = require('crypto');
const { Readable } = require('stream');
const assignmentStorage = require('../backend/src/services/assignmentStorage');
const databaseFileStorage = require('../backend/src/services/databaseFileStorage');
const { withMigrationLock, runSqlTransaction } = require('./migrationSafety');

const SOURCES = [
  {
    table: 'learning_material_files',
    select: `SELECT f.id,f.school_id,f.storage_key,f.original_name,f.content_type,f.file_size,
                    f.uploaded_by,f.stored_file_id
             FROM public.learning_material_files f`,
  },
  {
    table: 'assignment_attachments',
    select: `SELECT f.id,f.school_id,f.storage_key,f.original_name,f.content_type,f.file_size,
                    f.uploaded_by,f.stored_file_id
             FROM public.assignment_attachments f`,
  },
  {
    table: 'assignment_submission_files',
    select: `SELECT f.id,f.school_id,f.storage_key,f.original_name,f.content_type,f.file_size,
                    st.user_id AS uploaded_by,f.stored_file_id
             FROM public.assignment_submission_files f
             JOIN public.assignment_submissions sub
               ON sub.school_id=f.school_id AND sub.id=f.submission_id
             JOIN public.students st ON st.school_id=sub.school_id AND st.id=sub.student_id`,
  },
];

const positiveInt = (value, fallback, max) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
};

const readS3Body = async (body) => {
  const maxBytes = databaseFileStorage.getStorageLimits().maxFileBytes;
  if (Buffer.isBuffer(body)) {
    if (body.length > maxBytes) {
      throw Object.assign(new Error('Legacy object exceeds the configured per-file limit.'), { code: 'file_too_large' });
    }
    return body;
  }
  if (body instanceof Readable || body?.[Symbol.asyncIterator]) {
    const chunks = [];
    let total = 0;
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        throw Object.assign(new Error('Legacy object exceeds the configured per-file limit.'), { code: 'file_too_large' });
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks, total);
  }
  if (body && typeof body.transformToByteArray === 'function') {
    const buffer = Buffer.from(await body.transformToByteArray());
    if (buffer.length > maxBytes) {
      throw Object.assign(new Error('Legacy object exceeds the configured per-file limit.'), { code: 'file_too_large' });
    }
    return buffer;
  }
  throw Object.assign(new Error('Unsupported S3 response body.'), { code: 'invalid_s3_body' });
};

const safeMigrationError = (error) => String(error.code || error.name || 'migration_error')
  .replace(/[^a-zA-Z0-9_.-]/g, '_')
  .slice(0, 120);

const recordFailure = async (client, source, row, error) => {
  await client.query(
    `INSERT INTO public.file_storage_migration_progress
      (source_table,source_file_id,source_storage_key,school_id,status,attempts,
       source_file_size,last_error,started_at,updated_at)
     VALUES ($1,$2,$3,$4,'FAILED',1,$5,$6,NOW(),NOW())
     ON CONFLICT (source_table,source_file_id) DO UPDATE SET
       source_storage_key=EXCLUDED.source_storage_key,
       school_id=EXCLUDED.school_id,
       status='FAILED',
       source_file_size=EXCLUDED.source_file_size,
       last_error=EXCLUDED.last_error,
       started_at=COALESCE(public.file_storage_migration_progress.started_at,NOW()),
       updated_at=NOW()`,
    [source.table, row.id, row.storage_key, row.school_id, row.file_size, safeMigrationError(error)]
  );
};

const markStarted = async (client, source, row) => {
  await client.query(
    `INSERT INTO public.file_storage_migration_progress
      (source_table,source_file_id,source_storage_key,school_id,status,attempts,
       source_file_size,last_error,started_at,updated_at)
     VALUES ($1,$2,$3,$4,'PENDING',1,$5,NULL,NOW(),NOW())
     ON CONFLICT (source_table,source_file_id) DO UPDATE SET
       source_storage_key=EXCLUDED.source_storage_key,
       school_id=EXCLUDED.school_id,
       status='PENDING',
       attempts=public.file_storage_migration_progress.attempts+1,
       source_file_size=EXCLUDED.source_file_size,
       last_error=NULL,
       started_at=NOW(),
       updated_at=NOW()`,
    [source.table, row.id, row.storage_key, row.school_id, row.file_size]
  );
};

const markVerified = async (client, source, row, storedFile, sourceSha256) => {
  await client.query(
    `UPDATE public.file_storage_migration_progress
     SET status='VERIFIED',target_stored_file_id=$3,source_file_size=$4,
         source_sha256=$5,target_sha256=$6,last_error=NULL,
         completed_at=NOW(),updated_at=NOW()
     WHERE source_table=$1 AND source_file_id=$2`,
    [source.table, row.id, storedFile.id, row.file_size, sourceSha256, storedFile.sha256]
  );
};

const setFileStorageScope = (client, row) => client.query(
  `SELECT set_config('app.school_id',$1,TRUE),
          set_config('app.user_id',$2,TRUE),
          set_config('app.role','admin',TRUE)`,
  [String(row.school_id), String(row.uploaded_by || '')]
);

const loadBatch = async (client, source, afterId, limit) => {
  const result = await client.query(
    `${source.select}
     WHERE f.id>$1 AND f.storage_key IS NOT NULL
     ORDER BY f.id LIMIT $2`,
    [afterId, limit]
  );
  return result.rows;
};

async function backfillSourceFile(client, source, row) {
  const prior = await client.query(
    `SELECT status,target_stored_file_id,source_sha256,source_file_size
     FROM public.file_storage_migration_progress
     WHERE source_table=$1 AND source_file_id=$2`,
    [source.table, row.id]
  );
  const existingProgress = prior.rows[0];
  if (existingProgress?.status === 'VERIFIED'
      && String(existingProgress.target_stored_file_id) === String(row.stored_file_id)) {
    const stored = await runSqlTransaction(client, async () => {
      await setFileStorageScope(client, row);
      return databaseFileStorage.getFile({
        fileId: row.stored_file_id, schoolId: row.school_id, client,
      });
    });
    if (stored && Number(stored.file_size) === Number(row.file_size)
        && stored.sha256 === existingProgress.source_sha256) {
      return 'skipped';
    }
  }

  await markStarted(client, source, row);
  let sourceBuffer;
  let sourceSha256;
  try {
    if (!row.uploaded_by) {
      throw Object.assign(new Error('The original uploader could not be resolved.'), { code: 'missing_uploader' });
    }
    const response = await assignmentStorage.getPrivateFile(row.storage_key);
    sourceBuffer = await readS3Body(response.Body);
    sourceSha256 = crypto.createHash('sha256').update(sourceBuffer).digest('hex');
    if (sourceBuffer.length !== Number(row.file_size)) {
      throw Object.assign(new Error('Legacy object size does not match its metadata.'), { code: 'size_mismatch' });
    }
    await runSqlTransaction(client, async () => {
      await setFileStorageScope(client, row);
      const current = await client.query(
        `SELECT stored_file_id,storage_key FROM public.${source.table}
         WHERE school_id=$1 AND id=$2 FOR UPDATE`,
        [row.school_id, row.id]
      );
      if (!current.rowCount || current.rows[0].storage_key !== row.storage_key) {
        throw Object.assign(new Error('Legacy file reference changed during migration.'), { code: 'source_changed' });
      }

      let storedFile;
      if (current.rows[0].stored_file_id) {
        storedFile = await databaseFileStorage.getFile({
          fileId: current.rows[0].stored_file_id, schoolId: row.school_id, client,
        });
        if (!storedFile || storedFile.file_data.length !== sourceBuffer.length
            || storedFile.sha256 !== sourceSha256
            || !storedFile.file_data.equals(sourceBuffer)) {
          throw Object.assign(new Error('Existing PostgreSQL copy does not match the legacy file.'), { code: 'checksum_mismatch' });
        }
      } else {
        storedFile = await databaseFileStorage.storeFile({
          client,
          schoolId: row.school_id,
          uploadedBy: row.uploaded_by,
          file: { originalname: row.original_name, buffer: sourceBuffer },
        });
        const verified = await databaseFileStorage.getFile({
          fileId: storedFile.id, schoolId: row.school_id, client,
        });
        if (!verified || verified.file_data.length !== sourceBuffer.length
            || verified.sha256 !== sourceSha256
            || !verified.file_data.equals(sourceBuffer)) {
          throw Object.assign(new Error('PostgreSQL copy failed size or SHA-256 verification.'), { code: 'checksum_mismatch' });
        }
        storedFile = verified;
        const linked = await client.query(
          `UPDATE public.${source.table} SET stored_file_id=$1
           WHERE school_id=$2 AND id=$3 AND stored_file_id IS NULL
             AND storage_key=$4`,
          [storedFile.id, row.school_id, row.id, row.storage_key]
        );
        if (linked.rowCount !== 1) {
          throw Object.assign(new Error('Legacy file reference changed before verification completed.'), { code: 'source_changed' });
        }
      }
      await markVerified(client, source, row, storedFile, sourceSha256);
    });
    return 'copied';
  } catch (error) {
    await recordFailure(client, source, row, error);
    return 'failed';
  }
}

async function backfillS3FilesToPostgres({
  env = process.env,
  poolFactory,
  logger = console,
  batchSize = positiveInt(env.FILE_STORAGE_MIGRATION_BATCH_SIZE, 25, 100),
} = {}) {
  return withMigrationLock({ env, poolFactory, logger, action: async (client) => {
    const schema = await client.query(
      "SELECT to_regclass('public.stored_files') AS stored_files, to_regclass('public.file_storage_migration_progress') AS progress"
    );
    if (!schema.rows[0]?.stored_files || !schema.rows[0]?.progress) {
      throw new Error('Apply and verify the PostgreSQL file-storage schema migration before starting the S3 backfill.');
    }

    const summary = { copied: 0, skipped: 0, failed: 0 };
    for (const source of SOURCES) {
      let afterId = 0;
      while (true) {
        const rows = await loadBatch(client, source, afterId, batchSize);
        if (!rows.length) break;
        for (const row of rows) {
          const result = await backfillSourceFile(client, source, row);
          summary[result] += 1;
          afterId = Number(row.id);
        }
        logger.log(`PostgreSQL file backfill ${source.table}: processed ${rows.length} records; copied=${summary.copied}, skipped=${summary.skipped}, failed=${summary.failed}.`);
        if (rows.length < batchSize) break;
      }
    }
    return summary;
  } });
}

if (require.main === module) {
  backfillS3FilesToPostgres().then((summary) => {
    console.log(`S3 backfill finished: copied=${summary.copied}, skipped=${summary.skipped}, failed=${summary.failed}.`);
    if (summary.failed) process.exitCode = 1;
  }).catch((error) => {
    console.error('S3 file backfill failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  SOURCES,
  readS3Body,
  backfillSourceFile,
  backfillS3FilesToPostgres,
};
