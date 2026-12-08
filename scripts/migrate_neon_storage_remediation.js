require('dotenv').config({ path: require('path').join(__dirname, '../backend/.env') });
const fs = require('fs');
const path = require('path');
const {
  withMigrationLock,
  removeFileTransactionEnvelope,
  runSqlTransaction,
} = require('./migrationSafety');
const {
  assertPostgresFileStoragePostconditions,
} = require('./migrate_postgres_file_storage');

const MIGRATION_NAME = '20261208_neon_storage_remediation';
const MIGRATION_FILE = `${MIGRATION_NAME}_proposed.sql`;
const RECONCILIATION_TABLE = 'storage_object_reconciliation';
const RUNTIME_ROLE = 'mccarthy_runtime_70aef860';
const EXPECTED_COLUMNS = [
  ...['learning_material_files', 'assignment_attachments', 'assignment_submission_files']
    .flatMap((table) => [
      [table, 'storage_provider', 'text', 'YES'],
      [table, 'sha256', 'text', 'YES'],
    ]),
];
const EXPECTED_TRIGGERS = [
  ['learning_material_files_coordinate_storage', 'learning_material_files',
    'coordinate_external_file_reference()', 31],
  ['assignment_attachments_coordinate_storage', 'assignment_attachments',
    'coordinate_external_file_reference()', 31],
  ['assignment_submission_files_coordinate_storage', 'assignment_submission_files',
    'coordinate_external_file_reference()', 31],
  ['learning_material_files_queue_removed_storage', 'learning_material_files',
    'queue_removed_external_file()', 25],
  ['assignment_attachments_queue_removed_storage', 'assignment_attachments',
    'queue_removed_external_file()', 25],
  ['assignment_submission_files_queue_removed_storage', 'assignment_submission_files',
    'queue_removed_external_file()', 25],
];
const REQUIRED_CONSTRAINTS = [
  'learning_material_files_storage_provider_check',
  'learning_material_files_sha256_check',
  'assignment_attachments_storage_provider_check',
  'assignment_attachments_sha256_check',
  'assignment_submission_files_storage_provider_check',
  'assignment_submission_files_sha256_check',
  'storage_object_reconciliation_status_check',
  'storage_object_reconciliation_school_id_provider_object_key_key',
];
const REQUIRED_INDEXES = [
  'storage_object_reconciliation_status_idx',
  'storage_object_reconciliation_school_status_idx',
];

const assertNeonStoragePostconditions = async (client, { requireLedger = true } = {}) => {
  const table = await client.query(
    `SELECT c.relkind,c.relrowsecurity,c.relforcerowsecurity
     FROM pg_class c
     WHERE c.oid=to_regclass('public.${RECONCILIATION_TABLE}')`
  );
  const reconciliationTable = table.rows[0];
  if (!reconciliationTable
      || !['r', 'p'].includes(reconciliationTable.relkind)
      || reconciliationTable.relrowsecurity !== true
      || reconciliationTable.relforcerowsecurity !== true) {
    throw new Error('Neon storage schema drift: reconciliation table must exist with forced RLS.');
  }

  const columns = await client.query(
    `SELECT table_name,column_name,udt_name,is_nullable
     FROM information_schema.columns
     WHERE table_schema='public'
       AND (table_name='${RECONCILIATION_TABLE}'
         OR table_name IN ('learning_material_files','assignment_attachments','assignment_submission_files'))`
  );
  const columnSet = new Set(columns.rows.map((row) =>
    `${row.table_name}.${row.column_name}:${row.udt_name}:${row.is_nullable}`));
  const requiredColumns = [
    ...EXPECTED_COLUMNS.map(([tableName, column, type, nullable]) =>
      `${tableName}.${column}:${type}:${nullable}`),
    ...[
      ['id', 'int8', 'NO'],
      ['school_id', 'int4', 'NO'],
      ['provider', 'text', 'NO'],
      ['object_key', 'text', 'NO'],
      ['resource_type', 'text', 'NO'],
      ['resource_id', 'int8', 'YES'],
      ['kind', 'text', 'YES'],
      ['failure_reason', 'text', 'NO'],
      ['attempts', 'int4', 'NO'],
      ['status', 'text', 'NO'],
      ['created_at', 'timestamptz', 'NO'],
      ['updated_at', 'timestamptz', 'NO'],
      ['resolved_at', 'timestamptz', 'YES'],
    ].map(([column, type, nullable]) =>
      `${RECONCILIATION_TABLE}.${column}:${type}:${nullable}`),
  ];
  if (requiredColumns.some((column) => !columnSet.has(column))) {
    throw new Error('Neon storage schema drift: required provider, checksum, or reconciliation columns differ.');
  }

  const policy = await client.query(
    `SELECT policyname,cmd,qual,with_check
     FROM pg_policies
     WHERE schemaname='public' AND tablename=$1`,
    [RECONCILIATION_TABLE]
  );
  if (!policy.rows.some((row) => row.policyname === `${RECONCILIATION_TABLE}_school_scope`
      && row.cmd === 'ALL'
      && String(row.qual || '').includes('app.school_id')
      && String(row.with_check || '').includes('app.school_id'))) {
    throw new Error('Neon storage schema drift: forced school-scope policy is missing.');
  }

  const constraints = await client.query(
    `SELECT conname FROM pg_constraint
     WHERE conrelid=to_regclass('public.${RECONCILIATION_TABLE}')
        OR conrelid IN (
          to_regclass('public.learning_material_files'),
          to_regclass('public.assignment_attachments'),
          to_regclass('public.assignment_submission_files')
        )`
  );
  const constraintNames = new Set(constraints.rows.map((row) => row.conname));
  if (REQUIRED_CONSTRAINTS.some((name) => !constraintNames.has(name))) {
    throw new Error('Neon storage schema drift: one or more provider, checksum, or status constraints are missing.');
  }

  const indexes = await client.query(
    `SELECT indexname FROM pg_indexes
     WHERE schemaname='public' AND tablename=$1`,
    [RECONCILIATION_TABLE]
  );
  const indexNames = new Set(indexes.rows.map((row) => row.indexname));
  if (REQUIRED_INDEXES.some((name) => !indexNames.has(name))) {
    throw new Error('Neon storage schema drift: reconciliation indexes are missing.');
  }

  const triggers = await client.query(
    `SELECT expected.position,expected.trigger_name,t.tgtype,t.tgenabled,t.tgisinternal,t.tgconstraint,
            t.tgfoid=to_regprocedure('public.' || expected.function_name) AS correct_function
     FROM (VALUES
       ${EXPECTED_TRIGGERS.map(([name, tableName, fn, triggerType], index) =>
    `(${index + 1},'${name}','${tableName}','${fn}',${triggerType})`).join(',\n       ')}
     ) AS expected(position,trigger_name,table_name,function_name,trigger_type)
     LEFT JOIN pg_trigger t
       ON t.tgname=expected.trigger_name
      AND t.tgrelid=to_regclass('public.' || expected.table_name)
      AND NOT t.tgisinternal
     ORDER BY expected.position`
  );
  if (triggers.rows.length !== EXPECTED_TRIGGERS.length
      || triggers.rows.some((row, index) => Number(row.position) !== index + 1
        || row.trigger_name !== EXPECTED_TRIGGERS[index][0]
        || Number(row.tgtype) !== EXPECTED_TRIGGERS[index][3]
        || row.tgenabled !== 'O'
        || row.tgisinternal !== false
        || Number(row.tgconstraint) !== 0
        || row.correct_function !== true)) {
    throw new Error('Neon storage schema drift: reference coordination or cleanup triggers differ.');
  }

  const grants = await client.query(
    `SELECT has_table_privilege($1,'public.${RECONCILIATION_TABLE}','SELECT') AS can_select,
       has_table_privilege($1,'public.${RECONCILIATION_TABLE}','INSERT') AS can_insert,
       has_table_privilege($1,'public.${RECONCILIATION_TABLE}','UPDATE') AS can_update,
       has_sequence_privilege($1,'public.${RECONCILIATION_TABLE}_id_seq','USAGE') AS can_use_sequence,
       has_function_privilege($1,'public.coordinate_external_file_reference()','EXECUTE') AS can_coordinate,
       has_function_privilege($1,'public.queue_removed_external_file()','EXECUTE') AS can_queue`,
    [RUNTIME_ROLE]
  );
  const runtimeGrants = grants.rows[0];
  if (!runtimeGrants || Object.values(runtimeGrants).some((value) => value !== true)) {
    throw new Error('Neon storage schema drift: restricted runtime grants are missing.');
  }

  if (requireLedger) {
    const ledger = await client.query(
      'SELECT 1 FROM public.app_schema_migrations WHERE migration_name=$1',
      [MIGRATION_NAME]
    );
    if (!ledger.rowCount) throw new Error('Neon storage migration ledger entry is missing.');
  }
  return true;
};

async function runNeonStorageRemediationMigration({
  env = process.env,
  poolFactory,
  migrationsDirectory = path.join(__dirname, '../sql/migrations'),
  logger = console,
} = {}) {
  return withMigrationLock({ env, poolFactory, logger, action: async (client) => {
    await assertPostgresFileStoragePostconditions(client);

    const ledger = await client.query(
      'SELECT 1 FROM public.app_schema_migrations WHERE migration_name=$1',
      [MIGRATION_NAME]
    );
    if (ledger.rowCount) {
      await assertNeonStoragePostconditions(client);
      logger.log('Neon storage remediation matches its migration record.');
      return { applied: false, verified: true };
    }

    const sql = fs.readFileSync(path.join(migrationsDirectory, MIGRATION_FILE), 'utf8');
    await runSqlTransaction(client, async () => {
      await client.query(removeFileTransactionEnvelope(sql));
      await assertNeonStoragePostconditions(client);
    });
    logger.log('Neon storage remediation applied and verified on the approved development target.');
    return { applied: true, verified: true };
  } });
}

if (require.main === module) {
  runNeonStorageRemediationMigration().catch((error) => {
    console.error('Neon storage remediation failed:', String(error.code || error.name || 'migration_error'));
    process.exitCode = 1;
  });
}

module.exports = {
  MIGRATION_NAME,
  MIGRATION_FILE,
  EXPECTED_TRIGGERS,
  assertNeonStoragePostconditions,
  runNeonStorageRemediationMigration,
};
