const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EXPECTED_TRIGGERS,
  assertNeonStoragePostconditions,
  runNeonStorageRemediationMigration,
} = require('./migrate_neon_storage_remediation');

const makePostconditionClient = ({
  forceRls = true,
  disabledTrigger = null,
  hasLedger = true,
} = {}) => ({
  async query(sql) {
    if (/SELECT c\.relkind,c\.relrowsecurity,c\.relforcerowsecurity/.test(sql)) {
      return { rows: [{
        relkind: 'r',
        relrowsecurity: forceRls,
        relforcerowsecurity: forceRls,
      }] };
    }
    if (/information_schema\.columns/.test(sql)) {
      const metadataColumns = [
        ...['learning_material_files', 'assignment_attachments', 'assignment_submission_files']
          .flatMap((table_name) => [
            { table_name, column_name: 'storage_provider', udt_name: 'text', is_nullable: 'YES' },
            { table_name, column_name: 'sha256', udt_name: 'text', is_nullable: 'YES' },
          ]),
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
        ].map(([column_name, udt_name, is_nullable]) => ({
          table_name: 'storage_object_reconciliation',
          column_name,
          udt_name,
          is_nullable,
        })),
      ];
      return { rows: metadataColumns };
    }
    if (/FROM pg_policies/.test(sql)) {
      return { rows: [{
        policyname: 'storage_object_reconciliation_school_scope',
        cmd: 'ALL',
        qual: "(school_id = NULLIF(current_setting('app.school_id'::text, true), ''::text)::integer)",
        with_check: "(school_id = NULLIF(current_setting('app.school_id'::text, true), ''::text)::integer)",
      }] };
    }
    if (/FROM pg_constraint/.test(sql)) {
      return { rows: [
        'learning_material_files_storage_provider_check',
        'learning_material_files_sha256_check',
        'assignment_attachments_storage_provider_check',
        'assignment_attachments_sha256_check',
        'assignment_submission_files_storage_provider_check',
        'assignment_submission_files_sha256_check',
        'storage_object_reconciliation_status_check',
        'storage_object_reconciliation_school_id_provider_object_key_key',
      ].map((conname) => ({ conname })) };
    }
    if (/FROM pg_indexes/.test(sql)) {
      return { rows: [
        { indexname: 'storage_object_reconciliation_status_idx' },
        { indexname: 'storage_object_reconciliation_school_status_idx' },
      ] };
    }
    if (/FROM \(VALUES/.test(sql) && /pg_trigger/.test(sql)) {
      return {
        rows: EXPECTED_TRIGGERS.map(([trigger_name, , , tgtype], index) => ({
          position: index + 1,
          trigger_name,
          tgtype,
          tgenabled: trigger_name === disabledTrigger ? 'D' : 'O',
          tgisinternal: false,
          tgconstraint: 0,
          correct_function: true,
        })),
      };
    }
    if (/has_table_privilege/.test(sql)) {
      return { rows: [{
        can_select: true,
        can_insert: true,
        can_update: true,
        can_use_sequence: true,
        can_coordinate: true,
        can_queue: true,
      }] };
    }
    if (/FROM public\.app_schema_migrations/.test(sql)) {
      return { rows: hasLedger ? [{ '?column?': 1 }] : [], rowCount: hasLedger ? 1 : 0 };
    }
    throw new Error(`Unexpected postcondition query: ${sql}`);
  },
});

test('Neon storage postconditions require forced RLS, runtime grants and exact active triggers', async () => {
  assert.equal(await assertNeonStoragePostconditions(makePostconditionClient()), true);
  await assert.rejects(
    assertNeonStoragePostconditions(makePostconditionClient({ forceRls: false })),
    /must exist with forced RLS/
  );
  await assert.rejects(
    assertNeonStoragePostconditions(makePostconditionClient({
      disabledTrigger: 'assignment_attachments_coordinate_storage',
    })),
    /coordination or cleanup triggers differ/
  );
  await assert.rejects(
    assertNeonStoragePostconditions(makePostconditionClient({ hasLedger: false })),
    /migration ledger entry is missing/
  );
});

test('Neon storage migration rejects an unapproved target before connecting', async () => {
  let connected = false;
  await assert.rejects(
    runNeonStorageRemediationMigration({
      env: {},
      poolFactory: () => {
        connected = true;
        throw new Error('must not connect');
      },
    }),
    /DATABASE_URL_UNPOOLED is required/
  );
  assert.equal(connected, false);
});
