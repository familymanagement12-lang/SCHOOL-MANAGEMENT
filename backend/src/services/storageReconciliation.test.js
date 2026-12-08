const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const reconciliation = require('./storageReconciliation');
const remediationSql = fs.readFileSync(
  path.join(__dirname, '../../../sql/migrations/20261208_neon_storage_remediation_proposed.sql'),
  'utf8'
);

const makeDatabase = ({
  available = true,
  referenced = false,
  staleUploadIntent = false,
} = {}) => {
  const rows = new Map();
  const statements = [];
  const client = {
    async query(sql, values = []) {
      statements.push({ sql, values });
      const statement = sql.replace(/\s+/g, ' ').trim();
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(statement)) return { rowCount: 0, rows: [] };
      if (/set_config\('app\.school_id'/.test(statement)) return { rowCount: 1, rows: [] };
      if (/pg_advisory_xact_lock/.test(statement)) return { rowCount: 1, rows: [] };
      if (/to_regclass/.test(statement)) {
        return { rowCount: 1, rows: [{ relation: available ? 'storage_object_reconciliation' : null }] };
      }
      if (/SELECT 1 FROM \(/.test(statement)) {
        return { rowCount: referenced ? 1 : 0, rows: referenced ? [{ '?column?': 1 }] : [] };
      }
      if (/INSERT INTO public\.storage_object_reconciliation/.test(statement)) {
        const key = `${values[0]}|${values[1]}|${values[2]}`;
        rows.set(key, {
          school_id: values[0],
          provider: values[1],
          object_key: values[2],
          resource_type: values[3],
          resource_id: values[4],
          kind: values[5],
          failure_reason: values[6],
          attempts: values[7],
          status: values[8],
        });
        return { rowCount: 1, rows: [] };
      }
      if (/SET status='RETRYING'/.test(statement)) {
        const row = rows.get(`${values[0]}|${values[1]}|${values[2]}`);
        const eligible = row && (
          ['PENDING', 'RETRYING'].includes(row.status)
          || (row.status === 'UPLOADING' && staleUploadIntent)
          || row.status === 'FAILED'
        );
        if (!eligible) return { rowCount: 0, rows: [] };
        row.status = 'RETRYING';
        row.attempts += 1;
        return { rowCount: 1, rows: [{ attempts: row.attempts }] };
      }
      if (/SET status=\$4/.test(statement)) {
        const row = rows.get(`${values[0]}|${values[1]}|${values[2]}`);
        if (row) {
          row.status = values[3];
          row.failure_reason = values[4];
        }
        return { rowCount: row ? 1 : 0, rows: [] };
      }
      if (/SET status='RESOLVED'/.test(statement) || /SET status='DELETED'/.test(statement)) {
        const row = rows.get(`${values[0]}|${values[1]}|${values[2]}`);
        if (row) {
          row.status = /SET status='DELETED'/.test(statement) ? 'DELETED' : 'RESOLVED';
        }
        return { rowCount: row ? 1 : 0, rows: [] };
      }
      if (/SELECT school_id,provider,object_key/.test(statement)) {
        const candidates = Array.from(rows.values())
          .filter((row) => row.school_id === values[0] && (
            ['PENDING', 'RETRYING', 'FAILED'].includes(row.status)
            || (row.status === 'UPLOADING' && staleUploadIntent)
          ))
          .slice(0, values[1]);
        return { rowCount: candidates.length, rows: candidates };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  const pool = {
    async connect() { return client; },
    async query(sql) {
      if (/SELECT id FROM public\.schools/.test(sql)) {
        return { rowCount: 1, rows: [{ id: 7 }] };
      }
      if (/to_regclass/.test(sql)) {
        return { rowCount: 1, rows: [{ relation: available ? 'storage_object_reconciliation' : null }] };
      }
      return { rowCount: 0, rows: [] };
    },
  };
  return { pool, rows, statements };
};

const makeObject = (schoolId = 7) => ({
  provider: 'neon',
  storageKey: `neon/school/${schoolId}/assignments/10/attachment/${'a'.repeat(64)}`,
  resource: 'assignments',
  resourceId: 10,
  kind: 'attachment',
});

test('failed cleanup is durably queued and retried', async () => {
  reconciliation.clearPendingCleanupsForTests();
  const { pool, rows } = makeDatabase();
  let attempts = 0;
  const result = await reconciliation.cleanupAfterTransactionFailure({
    pool,
    schoolId: 7,
    timeoutMs: 50,
    objects: [makeObject()],
    deleteObject: async () => {
      attempts += 1;
      const error = new Error('unavailable');
      error.statusCode = 503;
      throw error;
    },
  });
  assert.equal(attempts, 3);
  assert.equal(result[0].status, 'pending');
  assert.equal(reconciliation.getPendingCleanups().length, 1);
  assert.equal(Array.from(rows.values())[0].status, 'PENDING');
});

test('cleanup never deletes an object referenced by any school association table', async () => {
  reconciliation.clearPendingCleanupsForTests();
  const { pool, statements } = makeDatabase({ referenced: true });
  let deleted = false;
  const result = await reconciliation.cleanupAfterTransactionFailure({
    pool,
    schoolId: 7,
    objects: [makeObject()],
    deleteObject: async () => { deleted = true; },
  });
  assert.equal(result[0].status, 'referenced');
  assert.equal(deleted, false);
  assert.equal(reconciliation.getPendingCleanups().length, 0);
  const referenceQuery = statements.find(({ sql }) => /SELECT 1 FROM \(/.test(sql)).sql;
  assert.match(referenceQuery, /learning_material_files/);
  assert.match(referenceQuery, /assignment_attachments/);
  assert.match(referenceQuery, /assignment_submission_files/);
});

test('cleanup obtains a transaction advisory lock before checking references', async () => {
  reconciliation.clearPendingCleanupsForTests();
  const { pool, statements } = makeDatabase({ referenced: true });
  const result = await reconciliation.cleanupAfterTransactionFailure({
    pool,
    schoolId: 7,
    objects: [makeObject()],
    deleteObject: async () => {},
  });
  const lockIndex = statements.findIndex(({ sql }) => /pg_advisory_xact_lock/.test(sql));
  const referenceIndex = statements.findIndex(({ sql }) => /SELECT 1 FROM \(/.test(sql));
  assert.equal(result[0].status, 'referenced');
  assert.ok(lockIndex >= 0);
  assert.ok(lockIndex < referenceIndex);
});

test('persisted cleanup is replayed after in-memory state is lost', async () => {
  reconciliation.clearPendingCleanupsForTests();
  const { pool, rows } = makeDatabase();
  await reconciliation.cleanupAfterTransactionFailure({
    pool,
    schoolId: 7,
    objects: [makeObject()],
    deleteObject: async () => {
      const error = new Error('temporary outage');
      error.statusCode = 503;
      throw error;
    },
  });
  reconciliation.clearPendingCleanupsForTests();

  const replayed = await reconciliation.processPendingCleanups({
    pool,
    deleteObject: async () => {},
  });
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].status, 'deleted');
  assert.equal(Array.from(rows.values())[0].status, 'DELETED');
});

test('upload intent is committed before an external upload and stale intents are reconciled', async () => {
  reconciliation.clearPendingCleanupsForTests();
  const { pool, rows } = makeDatabase();
  const record = {
    ...makeObject(),
    schoolId: 7,
    objectKey: makeObject().storageKey,
  };
  assert.equal(await reconciliation.recordUploadIntent({ pool, record }), true);
  assert.equal(Array.from(rows.values())[0].status, 'UPLOADING');

  const fresh = await reconciliation.processPendingCleanups({
    pool,
    deleteObject: async () => assert.fail('A fresh upload intent must not be deleted.'),
  });
  assert.equal(fresh.length, 0);

  const staleDatabase = makeDatabase({ staleUploadIntent: true });
  const staleRecord = { ...record, objectKey: `${record.objectKey}-stale` };
  await reconciliation.recordUploadIntent({ pool: staleDatabase.pool, record: staleRecord });
  let deleted = false;
  const replayed = await reconciliation.processPendingCleanups({
    pool: staleDatabase.pool,
    deleteObject: async () => { deleted = true; },
  });
  assert.equal(deleted, true);
  assert.equal(replayed[0].status, 'deleted');
  assert.equal(Array.from(staleDatabase.rows.values())[0].status, 'DELETED');
});

test('Neon activation requires the reconciliation table and all reference triggers', async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      return { rows: [{
        reconciliation_table: 'storage_object_reconciliation',
        material_trigger: '1',
        attachment_trigger: '1',
        submission_trigger: '1',
        material_cleanup_trigger: '1',
        attachment_cleanup_trigger: '1',
        submission_cleanup_trigger: '1',
        rls_enabled: true,
        rls_forced: true,
        school_policy: true,
        status_check: true,
        runtime_table_grants: true,
        runtime_sequence_grant: true,
        runtime_function_grants: true,
      }] };
    },
  };
  assert.equal(await reconciliation.verifyCoordinationSchema(client), true);
  assert.match(statements[0], /pg_trigger/);

  await assert.rejects(
    reconciliation.verifyCoordinationSchema({
      async query() {
        return { rows: [{
          reconciliation_table: null,
          material_trigger: '0',
          attachment_trigger: '0',
          submission_trigger: '0',
          material_cleanup_trigger: '0',
          attachment_cleanup_trigger: '0',
          submission_cleanup_trigger: '0',
          rls_enabled: false,
          rls_forced: false,
          school_policy: false,
          status_check: false,
          runtime_table_grants: false,
          runtime_sequence_grant: false,
          runtime_function_grants: false,
        }] };
      },
    }),
    /requires the approved reconciliation schema/
  );
});

test('proposed migration queues interrupted uploads and removed external references', () => {
  assert.match(remediationSql, /'UPLOADING'/);
  assert.match(remediationSql, /CREATE OR REPLACE FUNCTION public\.queue_removed_external_file/);
  assert.match(remediationSql, /learning_material_files_queue_removed_storage/);
  assert.match(remediationSql, /assignment_attachments_queue_removed_storage/);
  assert.match(remediationSql, /assignment_submission_files_queue_removed_storage/);
  assert.match(remediationSql, /GRANT EXECUTE ON FUNCTION public\.queue_removed_external_file\(\)/);
});

test('proposed migration fails closed on ledger, schema, and trigger mismatches', () => {
  assert.match(remediationSql, /to_regclass\('public\.app_schema_migrations'\)/);
  assert.match(remediationSql, /ledger\.migration_name = migration_id/);
  assert.match(remediationSql, /'learning_material_files','material_id'/);
  assert.match(remediationSql, /'assignment_submission_files','assignment_id'/);
  assert.match(remediationSql, /NOT relation_info\.relforcerowsecurity/);

  const triggerGuardIndex = remediationSql.indexOf('FOR expected_trigger IN');
  const firstDropIndex = remediationSql.indexOf('DROP TRIGGER IF EXISTS');
  assert.ok(triggerGuardIndex >= 0);
  assert.ok(firstDropIndex > triggerGuardIndex);
  assert.match(remediationSql, /existing_trigger\.tgfoid <> expected_trigger\.function_oid/);
  assert.match(remediationSql, /existing_trigger\.tgtype <> expected_trigger\.trigger_type/);
  assert.match(remediationSql, /existing_trigger\.tgenabled <> 'O'/);
  assert.equal((remediationSql.match(/1 \+ 2 \+ 4 \+ 8 \+ 16/g) || []).length, 3);
  assert.equal((remediationSql.match(/1 \+ 8 \+ 16/g) || []).length, 3);
  assert.match(
    remediationSql,
    /'public\.queue_removed_external_file\(\)'::REGPROCEDURE,\s+1 \+ 8 \+ 16\s*\),?/
  );

  const ledgerWriteIndex = remediationSql.indexOf(
    "VALUES ('20261208_neon_storage_remediation')"
  );
  const commitIndex = remediationSql.lastIndexOf('COMMIT;');
  assert.ok(ledgerWriteIndex >= 0 && ledgerWriteIndex < commitIndex);
});
