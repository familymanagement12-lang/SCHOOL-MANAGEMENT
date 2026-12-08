-- PROPOSED ADDITIVE MIGRATION - NOT VERIFIED OR APPLIED
-- Adds provider/checksum metadata, cross-instance reference coordination,
-- and durable orphan reconciliation. Apply only to an approved disposable
-- development database after reviewing its schema and runtime role. It fails
-- closed if the migration ledger is missing, this migration is already
-- recorded, prerequisites differ, or a same-named trigger is not the expected
-- trigger. This file is still proposed and has not been database-validated.

BEGIN;

DO $$
DECLARE
  migration_id CONSTANT TEXT := '20261208_neon_storage_remediation';
  missing_columns TEXT[];
BEGIN
  IF current_user = 'mccarthy_runtime_70aef860' THEN
    RAISE EXCEPTION 'Refusing to run a schema migration as the application runtime role.';
  END IF;

  IF to_regclass('public.app_schema_migrations') IS NULL THEN
    RAISE EXCEPTION 'Refusing Neon-storage remediation: public.app_schema_migrations is missing.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_attribute ledger_column
    WHERE ledger_column.attrelid = to_regclass('public.app_schema_migrations')
      AND ledger_column.attname = 'migration_name'
      AND ledger_column.atttypid = 'text'::regtype
      AND ledger_column.attnotnull
      AND NOT ledger_column.attisdropped
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint constraint_info
    JOIN pg_attribute ledger_column
      ON ledger_column.attrelid = constraint_info.conrelid
     AND ledger_column.attname = 'migration_name'
     AND NOT ledger_column.attisdropped
    WHERE constraint_info.conrelid = to_regclass('public.app_schema_migrations')
      AND constraint_info.contype IN ('p', 'u')
      AND constraint_info.conkey = ARRAY[ledger_column.attnum]::SMALLINT[]
  ) THEN
    RAISE EXCEPTION 'Refusing Neon-storage remediation: migration ledger must have a non-null TEXT migration_name primary or unique key.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.app_schema_migrations ledger
    WHERE ledger.migration_name = migration_id
  ) THEN
    RAISE EXCEPTION 'Neon-storage remediation % is already recorded in public.app_schema_migrations.',
      migration_id;
  END IF;

  SELECT array_agg(required.table_name || '.' || required.column_name)
  INTO missing_columns
  FROM (VALUES
    ('learning_material_files','school_id'),
    ('learning_material_files','material_id'),
    ('learning_material_files','storage_key'),
    ('learning_material_files','stored_file_id'),
    ('assignment_attachments','school_id'),
    ('assignment_attachments','assignment_id'),
    ('assignment_attachments','storage_key'),
    ('assignment_attachments','stored_file_id'),
    ('assignment_submission_files','school_id'),
    ('assignment_submission_files','assignment_id'),
    ('assignment_submission_files','storage_key'),
    ('assignment_submission_files','stored_file_id')
  ) AS required(table_name,column_name)
  LEFT JOIN information_schema.columns column_info
    ON column_info.table_schema='public'
   AND column_info.table_name=required.table_name
   AND column_info.column_name=required.column_name
  WHERE column_info.column_name IS NULL;

  IF missing_columns IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing Neon-storage remediation: prerequisite columns are missing: %.',
      array_to_string(missing_columns, ', ');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'schools'
      AND column_name = 'id'
      AND data_type = 'integer'
  ) THEN
    RAISE EXCEPTION 'Refusing Neon-storage remediation: public.schools.id must exist as INTEGER.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN (
        'learning_material_files','assignment_attachments','assignment_submission_files'
      )
      AND (
        (column_name = 'school_id' AND data_type <> 'integer')
        OR (column_name IN ('material_id','assignment_id','stored_file_id')
            AND data_type NOT IN ('integer','bigint'))
      )
  ) THEN
    RAISE EXCEPTION 'Refusing Neon-storage remediation: school/resource/file ID columns have unexpected types.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN (
        'learning_material_files','assignment_attachments','assignment_submission_files'
      )
      AND column_name IN ('storage_provider','sha256')
  ) THEN
    RAISE EXCEPTION 'Refusing Neon-storage remediation: storage metadata columns already exist; inspect their definitions before continuing.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_constraint constraint_info
    WHERE constraint_info.conname IN (
      'learning_material_files_storage_provider_check',
      'learning_material_files_sha256_check',
      'assignment_attachments_storage_provider_check',
      'assignment_attachments_sha256_check',
      'assignment_submission_files_storage_provider_check',
      'assignment_submission_files_sha256_check'
    )
      AND constraint_info.conrelid IN (
        to_regclass('public.learning_material_files'),
        to_regclass('public.assignment_attachments'),
        to_regclass('public.assignment_submission_files')
      )
  ) THEN
    RAISE EXCEPTION 'Refusing Neon-storage remediation: a named metadata constraint already exists; inspect its definition before continuing.';
  END IF;

  IF to_regclass('public.storage_object_reconciliation') IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing Neon-storage remediation: storage_object_reconciliation already exists without a recorded migration.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_class relation_info
    JOIN pg_namespace namespace_info ON namespace_info.oid=relation_info.relnamespace
    WHERE namespace_info.nspname='public'
      AND relation_info.relname IN (
        'learning_material_files','assignment_attachments','assignment_submission_files'
      )
      AND relation_info.relkind IN ('r','p')
      AND (NOT relation_info.relrowsecurity OR NOT relation_info.relforcerowsecurity)
  ) OR (
    SELECT COUNT(*)
    FROM pg_class relation_info
    JOIN pg_namespace namespace_info ON namespace_info.oid=relation_info.relnamespace
    WHERE namespace_info.nspname='public'
      AND relation_info.relname IN (
        'learning_material_files','assignment_attachments','assignment_submission_files'
      )
      AND relation_info.relkind IN ('r','p')
  ) <> 3 THEN
    RAISE EXCEPTION 'Refusing Neon-storage remediation: association tables must exist and enforce RLS.';
  END IF;
END $$;

ALTER TABLE public.learning_material_files
  ADD COLUMN storage_provider TEXT,
  ADD COLUMN sha256 TEXT;

ALTER TABLE public.assignment_attachments
  ADD COLUMN storage_provider TEXT,
  ADD COLUMN sha256 TEXT;

ALTER TABLE public.assignment_submission_files
  ADD COLUMN storage_provider TEXT,
  ADD COLUMN sha256 TEXT;

ALTER TABLE public.learning_material_files
  ADD CONSTRAINT learning_material_files_storage_provider_check
    CHECK (storage_provider IS NULL OR storage_provider IN ('database','s3','neon')),
  ADD CONSTRAINT learning_material_files_sha256_check
    CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$');

ALTER TABLE public.assignment_attachments
  ADD CONSTRAINT assignment_attachments_storage_provider_check
    CHECK (storage_provider IS NULL OR storage_provider IN ('database','s3','neon')),
  ADD CONSTRAINT assignment_attachments_sha256_check
    CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$');

ALTER TABLE public.assignment_submission_files
  ADD CONSTRAINT assignment_submission_files_storage_provider_check
    CHECK (storage_provider IS NULL OR storage_provider IN ('database','s3','neon')),
  ADD CONSTRAINT assignment_submission_files_sha256_check
    CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$');

CREATE TABLE public.storage_object_reconciliation (
  id BIGSERIAL PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('s3','neon')),
  object_key TEXT NOT NULL,
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'learning-materials','assignments','assignment-submissions'
  )),
  resource_id BIGINT,
  kind TEXT,
  failure_reason TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('UPLOADING','PENDING','RETRYING','RESOLVED','FAILED','DELETED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  UNIQUE (school_id, provider, object_key)
);

CREATE INDEX storage_object_reconciliation_status_idx
  ON public.storage_object_reconciliation(status, updated_at);

CREATE INDEX storage_object_reconciliation_school_status_idx
  ON public.storage_object_reconciliation(school_id, status, updated_at, id);

ALTER TABLE public.storage_object_reconciliation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storage_object_reconciliation FORCE ROW LEVEL SECURITY;
CREATE POLICY storage_object_reconciliation_school_scope
  ON public.storage_object_reconciliation
  FOR ALL
  USING (
    school_id = NULLIF(current_setting('app.school_id', TRUE), '')::INTEGER
  )
  WITH CHECK (
    school_id = NULLIF(current_setting('app.school_id', TRUE), '')::INTEGER
  );

CREATE OR REPLACE FUNCTION public.coordinate_external_file_reference()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  lock_key TEXT;
  provider_name TEXT;
  cleanup_status TEXT;
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.school_id IS NOT DISTINCT FROM NEW.school_id
     AND OLD.storage_key IS NOT DISTINCT FROM NEW.storage_key THEN
    RETURN NEW;
  END IF;

  IF TG_OP <> 'DELETE' AND NEW.storage_key IS NOT NULL THEN
    IF left(NEW.storage_key, length('neon/school/' || NEW.school_id::TEXT || '/'))
         = 'neon/school/' || NEW.school_id::TEXT || '/' THEN
      provider_name := 'neon';
    ELSIF left(NEW.storage_key, length('school/' || NEW.school_id::TEXT || '/'))
            = 'school/' || NEW.school_id::TEXT || '/' THEN
      provider_name := 's3';
    ELSE
      RAISE EXCEPTION 'External file key does not match its school.'
        USING ERRCODE = '23514';
    END IF;
    NEW.storage_provider := provider_name;
    IF provider_name = 'neon' THEN
      NEW.sha256 := substring(NEW.storage_key FROM '([0-9a-f]{64})$');
    ELSE
      NEW.sha256 := NULL;
    END IF;
  ELSIF TG_OP <> 'DELETE' AND NEW.stored_file_id IS NOT NULL THEN
    NEW.storage_provider := 'database';
    NEW.sha256 := NULL;
  END IF;

  IF TG_OP = 'DELETE' THEN
    FOR lock_key IN
      SELECT DISTINCT keys.key
      FROM unnest(ARRAY[OLD.storage_key]) AS keys(key)
      WHERE keys.key IS NOT NULL
      ORDER BY keys.key
    LOOP
      PERFORM pg_advisory_xact_lock(184731, hashtext(lock_key));
    END LOOP;
    RETURN OLD;
  END IF;

  FOR lock_key IN
    SELECT DISTINCT keys.key
    FROM unnest(ARRAY[
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.storage_key ELSE NULL END,
      NEW.storage_key
    ]) AS keys(key)
    WHERE keys.key IS NOT NULL
    ORDER BY keys.key
  LOOP
    PERFORM pg_advisory_xact_lock(184731, hashtext(lock_key));
  END LOOP;

  IF NEW.storage_key IS NOT NULL THEN
    SELECT reconciliation.status INTO cleanup_status
    FROM public.storage_object_reconciliation reconciliation
    WHERE reconciliation.school_id = NEW.school_id
      AND reconciliation.provider = provider_name
      AND reconciliation.object_key = NEW.storage_key;
    IF cleanup_status IN ('UPLOADING','PENDING','RETRYING','FAILED','DELETED') THEN
      RAISE EXCEPTION 'External file cleanup is pending; upload the object again before referencing it.'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION public.queue_removed_external_file()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  old_record JSONB := to_jsonb(OLD);
  new_record JSONB := to_jsonb(NEW);
  old_key TEXT;
  school INTEGER;
  provider_name TEXT;
  resource_name TEXT;
  resource_identifier BIGINT;
  object_kind TEXT;
BEGIN
  old_key := old_record->>'storage_key';
  IF TG_OP = 'UPDATE' THEN
    IF old_record->>'school_id' IS NOT DISTINCT FROM new_record->>'school_id'
       AND old_key IS NOT DISTINCT FROM new_record->>'storage_key' THEN
      RETURN NULL;
    END IF;
  END IF;
  IF old_key IS NULL THEN
    RETURN NULL;
  END IF;

  school := (old_record->>'school_id')::INTEGER;
  IF left(old_key, length('neon/school/' || school::TEXT || '/'))
       = 'neon/school/' || school::TEXT || '/' THEN
    provider_name := 'neon';
  ELSIF left(old_key, length('school/' || school::TEXT || '/'))
          = 'school/' || school::TEXT || '/' THEN
    provider_name := 's3';
  ELSE
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'learning_material_files' THEN
    resource_name := 'learning-materials';
    resource_identifier := (old_record->>'material_id')::BIGINT;
    object_kind := 'resource';
  ELSIF TG_TABLE_NAME = 'assignment_attachments' THEN
    resource_name := 'assignments';
    resource_identifier := (old_record->>'assignment_id')::BIGINT;
    object_kind := 'attachment';
  ELSE
    resource_name := 'assignment-submissions';
    resource_identifier := (old_record->>'assignment_id')::BIGINT;
    object_kind := CASE WHEN provider_name = 'neon'
      THEN split_part(old_key, '/', 6)
      ELSE 'submission'
    END;
  END IF;

  INSERT INTO public.storage_object_reconciliation
    (school_id,provider,object_key,resource_type,resource_id,kind,
     failure_reason,attempts,status,resolved_at,updated_at)
  VALUES
    (school,provider_name,old_key,resource_name,resource_identifier,
     object_kind,'reference_removed',0,'PENDING',NULL,NOW())
  ON CONFLICT (school_id,provider,object_key)
  DO UPDATE SET resource_type=EXCLUDED.resource_type,
                resource_id=EXCLUDED.resource_id,
                kind=EXCLUDED.kind,
                failure_reason='reference_removed',
                attempts=0,
                status='PENDING',
                resolved_at=NULL,
                updated_at=NOW();

  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION public.coordinate_external_file_reference() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.queue_removed_external_file() FROM PUBLIC;

-- pg_trigger.tgtype bit flags: ROW=1, BEFORE=2, INSERT=4, DELETE=8, UPDATE=16.
DO $$
DECLARE
  expected_trigger RECORD;
  existing_trigger RECORD;
BEGIN
  FOR expected_trigger IN
    SELECT *
    FROM (VALUES
      ('learning_material_files_coordinate_storage',
       'public.learning_material_files'::REGCLASS,
       'public.coordinate_external_file_reference()'::REGPROCEDURE,
       1 + 2 + 4 + 8 + 16),
      ('assignment_attachments_coordinate_storage',
       'public.assignment_attachments'::REGCLASS,
       'public.coordinate_external_file_reference()'::REGPROCEDURE,
       1 + 2 + 4 + 8 + 16),
      ('assignment_submission_files_coordinate_storage',
       'public.assignment_submission_files'::REGCLASS,
       'public.coordinate_external_file_reference()'::REGPROCEDURE,
       1 + 2 + 4 + 8 + 16),
      ('learning_material_files_queue_removed_storage',
       'public.learning_material_files'::REGCLASS,
       'public.queue_removed_external_file()'::REGPROCEDURE,
       1 + 8 + 16),
      ('assignment_attachments_queue_removed_storage',
       'public.assignment_attachments'::REGCLASS,
       'public.queue_removed_external_file()'::REGPROCEDURE,
       1 + 8 + 16),
      ('assignment_submission_files_queue_removed_storage',
       'public.assignment_submission_files'::REGCLASS,
       'public.queue_removed_external_file()'::REGPROCEDURE,
       1 + 8 + 16)
    ) AS expected(name, relation_oid, function_oid, trigger_type)
  LOOP
    SELECT trigger_info.tgfoid, trigger_info.tgtype, trigger_info.tgenabled,
           trigger_info.tgisinternal, trigger_info.tgconstraint
    INTO existing_trigger
    FROM pg_trigger trigger_info
    WHERE trigger_info.tgrelid = expected_trigger.relation_oid
      AND trigger_info.tgname = expected_trigger.name;

    IF FOUND AND (
      existing_trigger.tgfoid <> expected_trigger.function_oid
      OR existing_trigger.tgtype <> expected_trigger.trigger_type
      OR existing_trigger.tgenabled <> 'O'
      OR existing_trigger.tgisinternal
      OR existing_trigger.tgconstraint <> 0::OID
    ) THEN
      RAISE EXCEPTION
        'Refusing to replace unexpected trigger % on %; inspect its definition before migration.',
        expected_trigger.name, expected_trigger.relation_oid::REGCLASS;
    END IF;
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS learning_material_files_coordinate_storage
  ON public.learning_material_files;
CREATE TRIGGER learning_material_files_coordinate_storage
  BEFORE INSERT OR UPDATE OR DELETE ON public.learning_material_files
  FOR EACH ROW EXECUTE FUNCTION public.coordinate_external_file_reference();

DROP TRIGGER IF EXISTS assignment_attachments_coordinate_storage
  ON public.assignment_attachments;
CREATE TRIGGER assignment_attachments_coordinate_storage
  BEFORE INSERT OR UPDATE OR DELETE ON public.assignment_attachments
  FOR EACH ROW EXECUTE FUNCTION public.coordinate_external_file_reference();

DROP TRIGGER IF EXISTS assignment_submission_files_coordinate_storage
  ON public.assignment_submission_files;
CREATE TRIGGER assignment_submission_files_coordinate_storage
  BEFORE INSERT OR UPDATE OR DELETE ON public.assignment_submission_files
  FOR EACH ROW EXECUTE FUNCTION public.coordinate_external_file_reference();

DROP TRIGGER IF EXISTS learning_material_files_queue_removed_storage
  ON public.learning_material_files;
CREATE TRIGGER learning_material_files_queue_removed_storage
  AFTER DELETE OR UPDATE ON public.learning_material_files
  FOR EACH ROW EXECUTE FUNCTION public.queue_removed_external_file();

DROP TRIGGER IF EXISTS assignment_attachments_queue_removed_storage
  ON public.assignment_attachments;
CREATE TRIGGER assignment_attachments_queue_removed_storage
  AFTER DELETE OR UPDATE ON public.assignment_attachments
  FOR EACH ROW EXECUTE FUNCTION public.queue_removed_external_file();

DROP TRIGGER IF EXISTS assignment_submission_files_queue_removed_storage
  ON public.assignment_submission_files;
CREATE TRIGGER assignment_submission_files_queue_removed_storage
  AFTER DELETE OR UPDATE ON public.assignment_submission_files
  FOR EACH ROW EXECUTE FUNCTION public.queue_removed_external_file();

DO $$
DECLARE runtime_role TEXT := 'mccarthy_runtime_70aef860';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = runtime_role) THEN
    RAISE EXCEPTION 'Expected restricted runtime role % was not found.', runtime_role;
  END IF;
  EXECUTE format(
    'REVOKE ALL PRIVILEGES ON TABLE public.storage_object_reconciliation FROM %I',
    runtime_role
  );
  EXECUTE format(
    'GRANT SELECT,INSERT,UPDATE ON TABLE public.storage_object_reconciliation TO %I',
    runtime_role
  );
  EXECUTE format(
    'GRANT USAGE,SELECT ON SEQUENCE public.storage_object_reconciliation_id_seq TO %I',
    runtime_role
  );
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.coordinate_external_file_reference() TO %I',
    runtime_role
  );
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION public.queue_removed_external_file() TO %I',
    runtime_role
  );
END $$;

INSERT INTO public.app_schema_migrations (migration_name)
VALUES ('20261208_neon_storage_remediation');

COMMIT;
