const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  MIGRATION_FILE,
  assertPostgresFileStoragePostconditions,
  runPostgresFileStorageMigration,
} = require('./migrate_postgres_file_storage');

const migrationSql = fs.readFileSync(path.join(__dirname, '../sql/migrations', MIGRATION_FILE), 'utf8');

const requiredColumns = [
  ['stored_files','id','int8','NO'],
  ['stored_files','school_id','int4','NO'],
  ['stored_files','file_data','bytea','NO'],
  ['stored_files','original_name','text','NO'],
  ['stored_files','mime_type','text','NO'],
  ['stored_files','file_size','int8','NO'],
  ['stored_files','sha256','text','NO'],
  ['stored_files','uploaded_by','int4','NO'],
  ['stored_files','created_at','timestamptz','NO'],
  ...['learning_material_files','assignment_attachments','assignment_submission_files']
    .flatMap((table) => [
      [table,'storage_key','text','YES'],
      [table,'original_name','text','YES'],
      [table,'content_type','text','YES'],
      [table,'file_size','int8','YES'],
      [table,'stored_file_id','int8','YES'],
    ]),
  ['learning_material_files','uploaded_by','int4','YES'],
  ['assignment_attachments','uploaded_by','int4','YES'],
];

const postconditionClient = ({ forceRls = true } = {}) => ({
  async query(sql) {
    if (/SELECT c\.relname,c\.relrowsecurity,c\.relforcerowsecurity/.test(sql)) {
      return { rows: [
        { relname: 'stored_files', relrowsecurity: forceRls, relforcerowsecurity: forceRls },
        { relname: 'file_storage_migration_progress' },
        { relname: 'learning_material_files' },
        { relname: 'assignment_attachments' },
        { relname: 'assignment_submission_files' },
      ] };
    }
    if (/information_schema\.columns/.test(sql)) {
      return { rows: requiredColumns.map(([table_name,column_name,udt_name,is_nullable]) => ({
        table_name,column_name,udt_name,is_nullable,
      })) };
    }
    if (/FROM pg_policies/.test(sql)) {
      return { rows: [{ policyname: 'stored_files_school_scope', cmd: 'ALL' }] };
    }
    if (/FROM pg_constraint/.test(sql)) {
      return { rows: [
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
      ].map((conname) => ({ conname })) };
    }
    if (/FROM pg_indexes/.test(sql)) return { rows: [{ '?column?': 1 }], rowCount: 1 };
    if (/FROM pg_trigger/.test(sql)) {
      return { rows: [
        'stored_files_association_required',
        'learning_material_files_stored_file_required',
        'assignment_attachments_stored_file_required',
        'assignment_submission_files_stored_file_required',
      ].map((tgname) => ({ tgname })) };
    }
    if (/has_table_privilege/.test(sql)) {
      return { rows: [{
        can_select: true,can_insert: true,can_delete: true,
        can_delete_associations: true,
        can_read_migration_progress: false,can_use_sequence: true,can_validate_links: true,
      }] };
    }
    if (/app_schema_migrations/.test(sql)) return { rows: [{ '?column?': 1 }], rowCount: 1 };
    throw new Error(`Unexpected postcondition query: ${sql}`);
  },
});

test('BYTEA migration is additive and retains existing S3 metadata', () => {
  assert.match(migrationSql, /CREATE TABLE public\.stored_files[\s\S]*file_data BYTEA NOT NULL/);
  assert.match(migrationSql, /ALTER COLUMN storage_key DROP NOT NULL/);
  assert.match(migrationSql, /ADD COLUMN stored_file_id BIGINT UNIQUE/);
  assert.match(migrationSql, /FOREIGN KEY \(school_id, stored_file_id\)[\s\S]*REFERENCES public\.stored_files\(school_id, id\)/);
  assert.match(migrationSql, /file_size = octet_length\(file_data\)/);
  assert.match(migrationSql, /sha256 TEXT NOT NULL CHECK/);
  assert.match(migrationSql, /DEFERRABLE INITIALLY DEFERRED/);
  assert.doesNotMatch(migrationSql, /\bDROP\s+(?:TABLE|COLUMN)\b/i);
});

test('migration postconditions require forced RLS, link integrity, and restricted runtime access', async () => {
  assert.equal(await assertPostgresFileStoragePostconditions(postconditionClient()), true);
  await assert.rejects(
    assertPostgresFileStoragePostconditions(postconditionClient({ forceRls: false })),
    /must enforce row-level security/
  );
});

test('migration runner rejects an unapproved target before opening a database connection', async () => {
  let connected = false;
  await assert.rejects(
    runPostgresFileStorageMigration({
      env: {},
      poolFactory: () => { connected = true; throw new Error('must not connect'); },
    }),
    /DATABASE_URL_UNPOOLED is required/
  );
  assert.equal(connected, false);
});
