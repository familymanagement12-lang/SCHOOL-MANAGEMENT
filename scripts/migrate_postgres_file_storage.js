require('dotenv').config({ path: require('path').join(__dirname, '../backend/.env') });
const fs = require('fs');
const path = require('path');
const {
  withMigrationLock,
  runSqlTransaction,
  removeFileTransactionEnvelope,
} = require('./migrationSafety');
const { assertAssignmentSchemaPostconditions } = require('./migrate_learning_assignments');
const {
  assertAuthorizationPostconditions,
  assertLearningMaterialsPostconditions,
  assertAssignmentRecursionPostconditions,
} = require('./migrate_learning_platform');

const MIGRATION_NAME = '20261208_postgres_file_storage';
const MIGRATION_FILE = `${MIGRATION_NAME}.sql`;
const STORED_FILE_RELATIONS = [
  'stored_files',
  'file_storage_migration_progress',
  'learning_material_files',
  'assignment_attachments',
  'assignment_submission_files',
];
const RUNTIME_ROLE = 'mccarthy_runtime_70aef860';

async function assertPostgresFileStoragePostconditions(client, { requireLedger = true } = {}) {
  const relations = (await client.query(`
    SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY($1::text[])
  `, [STORED_FILE_RELATIONS])).rows;
  const relationNames = new Set(relations.map((relation) => relation.relname));
  if (STORED_FILE_RELATIONS.some((name) => !relationNames.has(name))) {
    throw new Error('PostgreSQL file storage schema drift: one or more required relations are missing.');
  }
  const storedFiles = relations.find((relation) => relation.relname === 'stored_files');
  if (!storedFiles.relrowsecurity || !storedFiles.relforcerowsecurity) {
    throw new Error('PostgreSQL file storage schema drift: stored_files must enforce row-level security.');
  }

  const columns = (await client.query(`
    SELECT table_name,column_name,udt_name,is_nullable
    FROM information_schema.columns
    WHERE table_schema='public' AND table_name=ANY($1::text[])
  `, [STORED_FILE_RELATIONS])).rows;
  const columnSet = new Set(columns.map((column) => `${column.table_name}.${column.column_name}:${column.udt_name}:${column.is_nullable}`));
  const requiredColumns = [
    'stored_files.id:int8:NO',
    'stored_files.school_id:int4:NO',
    'stored_files.file_data:bytea:NO',
    'stored_files.original_name:text:NO',
    'stored_files.mime_type:text:NO',
    'stored_files.file_size:int8:NO',
    'stored_files.sha256:text:NO',
    'stored_files.uploaded_by:int4:NO',
    'stored_files.created_at:timestamptz:NO',
    'learning_material_files.storage_key:text:YES',
    'learning_material_files.original_name:text:YES',
    'learning_material_files.content_type:text:YES',
    'learning_material_files.file_size:int8:YES',
    'learning_material_files.uploaded_by:int4:YES',
    'learning_material_files.stored_file_id:int8:YES',
    'assignment_attachments.storage_key:text:YES',
    'assignment_attachments.original_name:text:YES',
    'assignment_attachments.content_type:text:YES',
    'assignment_attachments.file_size:int8:YES',
    'assignment_attachments.uploaded_by:int4:YES',
    'assignment_attachments.stored_file_id:int8:YES',
    'assignment_submission_files.storage_key:text:YES',
    'assignment_submission_files.original_name:text:YES',
    'assignment_submission_files.content_type:text:YES',
    'assignment_submission_files.file_size:int8:YES',
    'assignment_submission_files.stored_file_id:int8:YES',
  ];
  if (requiredColumns.some((column) => !columnSet.has(column))) {
    throw new Error('PostgreSQL file storage schema drift: required columns or types differ.');
  }

  const policy = await client.query(`
    SELECT policyname,cmd FROM pg_policies
    WHERE schemaname='public' AND tablename='stored_files'
  `);
  if (!policy.rows.some((row) => row.policyname === 'stored_files_school_scope' && row.cmd === 'ALL')) {
    throw new Error('PostgreSQL file storage schema drift: stored_files school-scope policy is missing.');
  }

  const constraints = (await client.query(`
    SELECT conname,contype FROM pg_constraint
    WHERE conrelid=ANY($1::regclass[])
  `, [[
    'public.stored_files',
    'public.learning_material_files',
    'public.assignment_attachments',
    'public.assignment_submission_files',
  ]])).rows;
  const constraintNames = new Set(constraints.map((constraint) => constraint.conname));
  for (const constraint of [
    'stored_files_check',
    'stored_files_sha256_check',
    'stored_files_school_id_id_key',
    'stored_files_school_id_uploaded_by_fkey',
    'learning_material_files_school_stored_file_fkey',
    'learning_material_files_content_reference_check',
    'assignment_attachments_school_stored_file_fkey',
    'assignment_attachments_content_reference_check',
    'assignment_submission_files_school_stored_file_fkey',
    'assignment_submission_files_content_reference_check',
  ]) {
    if (!constraintNames.has(constraint)) {
      throw new Error(`PostgreSQL file storage schema drift: ${constraint} is missing.`);
    }
  }

  const index = await client.query(`
    SELECT 1 FROM pg_indexes
    WHERE schemaname='public' AND indexname='stored_files_school_created_idx'
  `);
  if (!index.rowCount) throw new Error('PostgreSQL file storage schema drift: the storage-usage index is missing.');

  const triggers = (await client.query(`
    SELECT tgname FROM pg_trigger
    WHERE tgrelid=ANY($1::regclass[]) AND NOT tgisinternal
  `, [[
    'public.stored_files',
    'public.learning_material_files',
    'public.assignment_attachments',
    'public.assignment_submission_files',
  ]])).rows;
  const triggerNames = new Set(triggers.map((trigger) => trigger.tgname));
  for (const trigger of [
    'stored_files_association_required',
    'learning_material_files_stored_file_required',
    'assignment_attachments_stored_file_required',
    'assignment_submission_files_stored_file_required',
  ]) {
    if (!triggerNames.has(trigger)) throw new Error(`PostgreSQL file storage schema drift: ${trigger} is missing.`);
  }

  const grants = (await client.query(`
    SELECT has_table_privilege($1,'public.stored_files','SELECT') AS can_select,
      has_table_privilege($1,'public.stored_files','INSERT') AS can_insert,
      has_table_privilege($1,'public.stored_files','DELETE') AS can_delete,
    (has_table_privilege($1,'public.learning_material_files','DELETE')
      AND has_table_privilege($1,'public.assignment_attachments','DELETE')
      AND has_table_privilege($1,'public.assignment_submission_files','DELETE')) AS can_delete_associations,
      has_table_privilege($1,'public.file_storage_migration_progress','SELECT') AS can_read_migration_progress,
      has_sequence_privilege($1,'public.stored_files_id_seq','USAGE') AS can_use_sequence,
      has_function_privilege($1,'public.assert_stored_file_association()','EXECUTE') AS can_validate_links
  `, [RUNTIME_ROLE])).rows[0];
  if (!grants || grants.can_select !== true || grants.can_insert !== true
      || grants.can_delete !== true || grants.can_delete_associations !== true
      || grants.can_use_sequence !== true
      || grants.can_read_migration_progress !== false || grants.can_validate_links !== true) {
    throw new Error('PostgreSQL file storage schema drift: runtime grants are missing or too broad.');
  }

  if (requireLedger) {
    const ledger = await client.query(
      'SELECT 1 FROM public.app_schema_migrations WHERE migration_name=$1',
      [MIGRATION_NAME]
    );
    if (!ledger.rowCount) throw new Error('PostgreSQL file storage migration ledger entry is missing.');
  }
  return true;
}

async function runPostgresFileStorageMigration({
  env = process.env,
  poolFactory,
  migrationsDirectory = path.join(__dirname, '../sql/migrations'),
  logger = console,
} = {}) {
  return withMigrationLock({ env, poolFactory, logger, action: async (client) => {
    await assertAssignmentSchemaPostconditions(client);
    await assertAuthorizationPostconditions(client, { recursionFixed: true });
    await assertLearningMaterialsPostconditions(client);
    await assertAssignmentRecursionPostconditions(client);

    const ledger = await client.query(
      'SELECT 1 FROM public.app_schema_migrations WHERE migration_name=$1',
      [MIGRATION_NAME]
    );
    if (ledger.rowCount) {
      await assertPostgresFileStoragePostconditions(client);
      logger.log('PostgreSQL BYTEA file storage matches its migration record.');
      return { applied: false, verified: true };
    }

    const existing = await client.query(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY($1::text[])
    `, [['stored_files', 'file_storage_migration_progress']]);
    if (existing.rowCount) {
      throw new Error('Refusing PostgreSQL file-storage migration: unrecorded storage schema already exists.');
    }

    const sql = fs.readFileSync(path.join(migrationsDirectory, MIGRATION_FILE), 'utf8');
    await runSqlTransaction(client, async () => {
      await client.query(removeFileTransactionEnvelope(sql));
      await assertPostgresFileStoragePostconditions(client);
    });
    logger.log('PostgreSQL BYTEA file-storage schema applied and verified on the approved development target.');
    return { applied: true, verified: true };
  } });
}

if (require.main === module) {
  runPostgresFileStorageMigration().catch((error) => {
    console.error('PostgreSQL file-storage migration failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  MIGRATION_NAME,
  MIGRATION_FILE,
  STORED_FILE_RELATIONS,
  assertPostgresFileStoragePostconditions,
  runPostgresFileStorageMigration,
};
