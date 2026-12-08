const crypto = require('crypto');

const pending = new Map();
const LOCK_CLASS = 184731;
const RETRY_LIMIT = 3;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_INTERVAL_MS = 60 * 1000;
const UPLOAD_INTENT_STALE_MINUTES = 5;
const FAILED_RETRY_MINUTES = 15;
const RESOURCE_TABLES = Object.freeze({
  'learning-materials': 'learning_material_files',
  assignments: 'assignment_attachments',
  'assignment-submissions': 'assignment_submission_files',
});

const safeReason = (error) => {
  const reason = error?.code || error?.name || 'unknown_error';
  return String(reason).slice(0, 120);
};

const recordPendingCleanup = (record) => {
  const id = record.objectKey
    ? crypto.createHash('sha256').update(record.objectKey).digest('hex')
    : crypto.randomUUID();
  pending.set(id, { ...record, id, attempts: record.attempts || 0, updatedAt: new Date().toISOString() });
  return pending.get(id);
};

const isRetryable = (error) => {
  const status = Number(error?.statusCode || error?.$metadata?.httpStatusCode || error?.status || 0);
  return !error || status === 0 || status === 408 || status === 429 || status >= 500;
};

const withTimeout = async (operation, timeoutMs = 10000, controller) => {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller?.abort();
          const error = new Error('Storage reconciliation timed out.');
          error.code = 'STORAGE_CLEANUP_TIMEOUT';
          error.statusCode = 408;
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const setSchoolScope = (client, schoolId) => client.query(
  "SELECT set_config('app.school_id', $1, TRUE)",
  [String(schoolId)]
);

const lockObject = (client, objectKey) => client.query(
  'SELECT pg_advisory_xact_lock($1, hashtext($2))',
  [LOCK_CLASS, objectKey]
);

const tableExists = async (client) => {
  const result = await client.query(
    "SELECT to_regclass('public.storage_object_reconciliation') AS relation"
  );
  return Boolean(result.rows[0]?.relation);
};

const verifyCoordinationSchema = async (client) => {
  const result = await client.query(
    `SELECT
       to_regclass('public.storage_object_reconciliation') AS reconciliation_table,
       COUNT(*) FILTER (WHERE t.tgname = 'learning_material_files_coordinate_storage'
         AND t.tgrelid = to_regclass('public.learning_material_files')) AS material_trigger,
       COUNT(*) FILTER (WHERE t.tgname = 'assignment_attachments_coordinate_storage'
         AND t.tgrelid = to_regclass('public.assignment_attachments')) AS attachment_trigger,
       COUNT(*) FILTER (WHERE t.tgname = 'assignment_submission_files_coordinate_storage'
         AND t.tgrelid = to_regclass('public.assignment_submission_files')) AS submission_trigger,
       COUNT(*) FILTER (WHERE t.tgname = 'learning_material_files_queue_removed_storage'
         AND t.tgrelid = to_regclass('public.learning_material_files')) AS material_cleanup_trigger,
       COUNT(*) FILTER (WHERE t.tgname = 'assignment_attachments_queue_removed_storage'
         AND t.tgrelid = to_regclass('public.assignment_attachments')) AS attachment_cleanup_trigger,
       COUNT(*) FILTER (WHERE t.tgname = 'assignment_submission_files_queue_removed_storage'
         AND t.tgrelid = to_regclass('public.assignment_submission_files')) AS submission_cleanup_trigger,
       (SELECT c.relrowsecurity FROM pg_class c
        WHERE c.oid = to_regclass('public.storage_object_reconciliation')) AS rls_enabled,
       (SELECT c.relforcerowsecurity FROM pg_class c
        WHERE c.oid = to_regclass('public.storage_object_reconciliation')) AS rls_forced,
       EXISTS (SELECT 1 FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'storage_object_reconciliation'
           AND policyname = 'storage_object_reconciliation_school_scope'
           AND qual LIKE '%app.school_id%' AND with_check LIKE '%app.school_id%') AS school_policy,
       EXISTS (SELECT 1 FROM pg_constraint
         WHERE conrelid = to_regclass('public.storage_object_reconciliation')
           AND conname = 'storage_object_reconciliation_status_check') AS status_check,
       CASE WHEN to_regclass('public.storage_object_reconciliation') IS NOT NULL
         THEN has_table_privilege(current_user, to_regclass('public.storage_object_reconciliation'), 'SELECT')
          AND has_table_privilege(current_user, to_regclass('public.storage_object_reconciliation'), 'INSERT')
          AND has_table_privilege(current_user, to_regclass('public.storage_object_reconciliation'), 'UPDATE')
         ELSE FALSE END AS runtime_table_grants,
       CASE WHEN to_regclass('public.storage_object_reconciliation_id_seq') IS NOT NULL
         THEN has_sequence_privilege(current_user, to_regclass('public.storage_object_reconciliation_id_seq'), 'USAGE')
         ELSE FALSE END AS runtime_sequence_grant,
       CASE WHEN to_regprocedure('public.coordinate_external_file_reference()') IS NOT NULL
         THEN has_function_privilege(current_user, to_regprocedure('public.coordinate_external_file_reference()'), 'EXECUTE')
         ELSE FALSE END
       AND CASE WHEN to_regprocedure('public.queue_removed_external_file()') IS NOT NULL
         THEN has_function_privilege(current_user, to_regprocedure('public.queue_removed_external_file()'), 'EXECUTE')
         ELSE FALSE END AS runtime_function_grants
     FROM pg_trigger t
     WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
       AND t.tgrelid IN (
         to_regclass('public.learning_material_files'),
         to_regclass('public.assignment_attachments'),
         to_regclass('public.assignment_submission_files')
       )`
  );
  const row = result.rows[0];
  if (!row?.reconciliation_table
      || Number(row.material_trigger) !== 1
      || Number(row.attachment_trigger) !== 1
      || Number(row.submission_trigger) !== 1
      || Number(row.material_cleanup_trigger) !== 1
      || Number(row.attachment_cleanup_trigger) !== 1
      || Number(row.submission_cleanup_trigger) !== 1
      || row.rls_enabled !== true
      || row.rls_forced !== true
      || row.school_policy !== true
      || row.status_check !== true
      || row.runtime_table_grants !== true
      || row.runtime_sequence_grant !== true
      || row.runtime_function_grants !== true) {
    throw new Error('Neon storage requires the approved reconciliation schema, forced school RLS, runtime grants, and active reference and cleanup triggers.');
  }
  return true;
};

const associationTableFor = (resource) => {
  const table = RESOURCE_TABLES[resource];
  if (!table) throw new Error('Unsupported reconciliation resource.');
  return table;
};

const validateRecord = (record) => {
  if (!Number.isSafeInteger(Number(record.schoolId)) || Number(record.schoolId) <= 0) {
    throw new Error('Invalid reconciliation school.');
  }
  if (!['s3', 'neon'].includes(record.provider)) {
    throw new Error('Unsupported reconciliation provider.');
  }
  if (typeof record.objectKey !== 'string' || !record.objectKey || record.objectKey.length > 1024) {
    throw new Error('Invalid reconciliation object key.');
  }
  associationTableFor(record.resource);
};

const upsertRecord = (client, record, status, failureReason, attempts) => client.query(
  `INSERT INTO public.storage_object_reconciliation
   (school_id,provider,object_key,resource_type,resource_id,kind,failure_reason,attempts,status,
    resolved_at,updated_at)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
     CASE WHEN $9 IN ('RESOLVED','DELETED') THEN NOW() ELSE NULL END,NOW())
   ON CONFLICT (school_id,provider,object_key)
   DO UPDATE SET resource_type=EXCLUDED.resource_type,
                 resource_id=EXCLUDED.resource_id,
                 kind=EXCLUDED.kind,
                 failure_reason=EXCLUDED.failure_reason,
                 attempts=EXCLUDED.attempts,
                 status=EXCLUDED.status,
                 resolved_at=EXCLUDED.resolved_at,
                 updated_at=NOW()`,
  [record.schoolId, record.provider, record.objectKey, record.resource,
    record.resourceId, record.kind, failureReason, attempts, status]
);

const referenceExists = async (client, record) => {
  const reference = await client.query(
    `SELECT 1 FROM (
       SELECT 1 FROM public.learning_material_files WHERE school_id=$1 AND storage_key=$2
       UNION ALL
       SELECT 1 FROM public.assignment_attachments WHERE school_id=$1 AND storage_key=$2
       UNION ALL
       SELECT 1 FROM public.assignment_submission_files WHERE school_id=$1 AND storage_key=$2
     ) references_found LIMIT 1`,
    [record.schoolId, record.objectKey]
  );
  return reference.rowCount > 0;
};

const attemptPendingCleanup = async ({ pool, record, deleteObject, timeoutMs = 10000 }) => {
  const client = await pool.connect();
  let transactionOpen = false;
  let cleanupError = null;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    await setSchoolScope(client, record.schoolId);
    await lockObject(client, record.objectKey);
    const claimed = await client.query(
      `UPDATE public.storage_object_reconciliation
       SET status='RETRYING',attempts=attempts+1,updated_at=NOW()
       WHERE school_id=$1 AND provider=$2 AND object_key=$3
         AND (
           status IN ('PENDING','RETRYING')
           OR (status='UPLOADING' AND updated_at <= NOW() - INTERVAL '${UPLOAD_INTENT_STALE_MINUTES} minutes')
           OR (status='FAILED' AND updated_at <= NOW() - INTERVAL '${FAILED_RETRY_MINUTES} minutes')
         )
       RETURNING attempts`,
      [record.schoolId, record.provider, record.objectKey]
    );
    if (!claimed.rowCount) {
      await client.query('COMMIT');
      transactionOpen = false;
      return { status: 'resolved', attempts: record.attempts || 0 };
    }

    record.attempts = Number(claimed.rows[0].attempts);
    if (await referenceExists(client, record)) {
      await client.query(
        `UPDATE public.storage_object_reconciliation
         SET status='RESOLVED',failure_reason='referenced_object_preserved',
             resolved_at=NOW(),updated_at=NOW()
         WHERE school_id=$1 AND provider=$2 AND object_key=$3`,
        [record.schoolId, record.provider, record.objectKey]
      );
      await client.query('COMMIT');
      transactionOpen = false;
      return { status: 'referenced', attempts: record.attempts };
    }

    try {
      const controller = new AbortController();
      await withTimeout(
        Promise.resolve().then(() => deleteObject(record, controller.signal)),
        timeoutMs,
        controller
      );
    } catch (error) {
      cleanupError = error;
      const status = isRetryable(error) ? 'PENDING' : 'FAILED';
      await client.query(
        `UPDATE public.storage_object_reconciliation
         SET status=$4,failure_reason=$5,updated_at=NOW()
         WHERE school_id=$1 AND provider=$2 AND object_key=$3`,
        [record.schoolId, record.provider, record.objectKey, status, safeReason(error)]
      );
      await client.query('COMMIT');
      transactionOpen = false;
      return { status: status === 'PENDING' ? 'pending' : 'failed', attempts: record.attempts, error };
    }

    await client.query(
      `UPDATE public.storage_object_reconciliation
       SET status='DELETED',failure_reason='object_deleted',
           resolved_at=NOW(),updated_at=NOW()
       WHERE school_id=$1 AND provider=$2 AND object_key=$3`,
      [record.schoolId, record.provider, record.objectKey]
    );
    await client.query('COMMIT');
    transactionOpen = false;
    return { status: 'deleted', attempts: record.attempts };
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    if (cleanupError) {
      console.error('[storage-reconciliation] cleanup attempt failed', {
        provider: record.provider,
        schoolId: record.schoolId,
        resource: record.resource,
        resourceId: record.resourceId,
        reason: safeReason(cleanupError),
      });
    }
  }
};

const persistPendingRecord = async ({ pool, record, reason }) => {
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    await setSchoolScope(client, record.schoolId);
    await lockObject(client, record.objectKey);
    if (await tableExists(client)) {
      await upsertRecord(client, record, 'PENDING', reason, record.attempts || 0);
    }
    await client.query('COMMIT');
    transactionOpen = false;
    return true;
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

const markObjectAvailable = async ({ client, provider, schoolId, objectKey }) => {
  const record = {
    provider,
    schoolId: Number(schoolId),
    objectKey,
    resource: 'assignments',
    resourceId: null,
    kind: null,
  };
  validateRecord(record);
  if (!client || typeof client.query !== 'function') {
    throw new TypeError('markObjectAvailable requires a PostgreSQL transaction client.');
  }
  await lockObject(client, objectKey);
  if (!(await tableExists(client))) return false;
  await client.query(
    `UPDATE public.storage_object_reconciliation
     SET status='RESOLVED',failure_reason='object_uploaded',
         resolved_at=NOW(),updated_at=NOW()
     WHERE school_id=$1 AND provider=$2 AND object_key=$3
       AND status IN ('UPLOADING','PENDING','RETRYING','FAILED','DELETED')`,
    [schoolId, provider, objectKey]
  );
  return true;
};

const recordUploadIntent = async ({ pool, record }) => {
  validateRecord(record);
  if (!pool || typeof pool.connect !== 'function') {
    throw new TypeError('recordUploadIntent requires a PostgreSQL pool.');
  }
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    await setSchoolScope(client, record.schoolId);
    await lockObject(client, record.objectKey);
    if (!(await tableExists(client))) {
      await client.query('COMMIT');
      transactionOpen = false;
      return false;
    }
    await upsertRecord(client, record, 'UPLOADING', 'upload_in_progress', 0);
    await client.query('COMMIT');
    transactionOpen = false;
    return true;
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

const cleanupAfterTransactionFailure = async ({
  objects = [],
  schoolId,
  pool,
  deleteObject,
  timeoutMs = 10000,
}) => {
  const results = [];
  for (const object of objects) {
    const record = {
      provider: object.provider,
      objectKey: object.storageKey,
      schoolId: Number(schoolId),
      resource: object.resource || null,
      resourceId: object.resourceId || null,
      kind: object.kind || null,
      reason: object.reason || 'database_transaction_failed',
      attempts: 0,
    };
    let client;
    let transactionOpen = false;
    try {
      validateRecord(record);
      client = await pool.connect();
      await client.query('BEGIN');
      transactionOpen = true;
      await setSchoolScope(client, record.schoolId);
      await lockObject(client, record.objectKey);
      if (await referenceExists(client, record)) {
        await client.query('COMMIT');
        transactionOpen = false;
        results.push({ ...record, status: 'referenced', attempts: 0 });
        continue;
      }

      if (await tableExists(client)) {
        await upsertRecord(client, record, 'PENDING', record.reason, 0);
        await client.query('COMMIT');
        transactionOpen = false;
        client.release();
        client = null;
        for (let attempt = 0; attempt < RETRY_LIMIT; attempt += 1) {
          const result = await attemptPendingCleanup({ pool, record, deleteObject, timeoutMs });
          if (result.status !== 'pending') {
            if (result.status === 'failed') recordPendingCleanup({ ...record, attempts: result.attempts });
            results.push({ ...record, status: result.status, attempts: result.attempts });
            break;
          }
          record.attempts = result.attempts;
          if (attempt === RETRY_LIMIT - 1) {
            recordPendingCleanup(record);
            results.push({ ...record, status: 'pending', attempts: result.attempts });
          }
        }
        continue;
      }

      let lastError;
      for (let attempt = 1; attempt <= RETRY_LIMIT; attempt += 1) {
        record.attempts = attempt;
        try {
          const controller = new AbortController();
          await withTimeout(
            Promise.resolve().then(() => deleteObject(record, controller.signal)),
            timeoutMs,
            controller
          );
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (!isRetryable(error)) break;
        }
      }
      if (lastError) {
        record.reason = safeReason(lastError);
        recordPendingCleanup(record);
        console.error('[storage-reconciliation] cleanup failed', {
          provider: record.provider,
          schoolId: record.schoolId,
          resource: record.resource,
          resourceId: record.resourceId,
          reason: record.reason,
        });
        results.push({ ...record, status: 'pending', attempts: record.attempts });
      } else {
        results.push({ ...record, status: 'deleted', attempts: record.attempts });
      }
      await client.query('COMMIT');
      transactionOpen = false;
    } catch (error) {
      record.reason = safeReason(error);
      recordPendingCleanup(record);
      if (client && transactionOpen) await client.query('ROLLBACK').catch(() => undefined);
      try {
        await persistPendingRecord({ pool, record, reason: record.reason });
      } catch (persistenceError) {
        console.error('[storage-reconciliation] pending cleanup could not be persisted', {
          provider: record.provider,
          schoolId: record.schoolId,
          resource: record.resource,
          resourceId: record.resourceId,
          reason: safeReason(persistenceError),
        });
      }
      console.error('[storage-reconciliation] reconciliation failed', {
        provider: record.provider,
        schoolId: record.schoolId,
        resource: record.resource,
        resourceId: record.resourceId,
        reason: record.reason,
      });
      results.push({ ...record, status: 'pending', attempts: record.attempts });
    } finally {
      if (client) client.release();
    }
  }
  return results;
};

const processPendingCleanups = async ({
  pool,
  deleteObject,
  batchSize = DEFAULT_BATCH_SIZE,
  timeoutMs = 10000,
}) => {
  const schools = await pool.query('SELECT id FROM public.schools ORDER BY id');
  const results = [];
  for (const { id: schoolId } of schools.rows) {
    const client = await pool.connect();
    let candidates;
    try {
      await client.query('BEGIN');
      await setSchoolScope(client, schoolId);
      const rows = await client.query(
        `SELECT school_id,provider,object_key,resource_type,resource_id,kind,attempts
         FROM public.storage_object_reconciliation
         WHERE school_id=$1 AND (
           status IN ('PENDING','RETRYING')
           OR (status='UPLOADING' AND updated_at <= NOW() - INTERVAL '${UPLOAD_INTENT_STALE_MINUTES} minutes')
           OR (status='FAILED' AND updated_at <= NOW() - INTERVAL '${FAILED_RETRY_MINUTES} minutes')
         )
         ORDER BY updated_at,id LIMIT $2`,
        [schoolId, batchSize]
      );
      candidates = rows.rows;
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    for (const candidate of candidates) {
      const record = {
        schoolId: Number(candidate.school_id),
        provider: candidate.provider,
        objectKey: candidate.object_key,
        resource: candidate.resource_type,
        resourceId: candidate.resource_id,
        kind: candidate.kind,
        attempts: Number(candidate.attempts || 0),
      };
      validateRecord(record);
      results.push({
        ...record,
        ...(await attemptPendingCleanup({ pool, record, deleteObject, timeoutMs })),
      });
    }
  }
  return results;
};

const startReconciliationWorker = async ({
  pool,
  deleteObject,
  intervalMs = DEFAULT_INTERVAL_MS,
  batchSize = DEFAULT_BATCH_SIZE,
}) => {
  const available = await pool.query(
    "SELECT to_regclass('public.storage_object_reconciliation') AS relation"
  );
  if (!available.rows[0]?.relation) return () => {};

  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await processPendingCleanups({ pool, deleteObject, batchSize });
    } catch (error) {
      console.error('[storage-reconciliation] worker run failed', { reason: safeReason(error) });
    } finally {
      running = false;
    }
  };
  const timer = setInterval(run, intervalMs);
  timer.unref();
  run();
  return () => clearInterval(timer);
};

const getPendingCleanups = () => Array.from(pending.values());

const clearPendingCleanupsForTests = () => pending.clear();

module.exports = {
  cleanupAfterTransactionFailure,
  recordUploadIntent,
  markObjectAvailable,
  verifyCoordinationSchema,
  processPendingCleanups,
  startReconciliationWorker,
  getPendingCleanups,
  clearPendingCleanupsForTests,
};
