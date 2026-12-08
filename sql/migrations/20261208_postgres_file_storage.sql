BEGIN;

CREATE TABLE public.stored_files (
  id BIGSERIAL PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  file_data BYTEA NOT NULL,
  original_name TEXT NOT NULL CHECK (length(trim(original_name)) BETWEEN 1 AND 180),
  mime_type TEXT NOT NULL,
  file_size BIGINT NOT NULL CHECK (file_size > 0 AND file_size = octet_length(file_data)),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  uploaded_by INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (school_id, uploaded_by) REFERENCES public.users(school_id, id) ON DELETE RESTRICT,
  CONSTRAINT stored_files_school_id_id_key UNIQUE (school_id, id)
);

ALTER TABLE public.learning_material_files
  ALTER COLUMN storage_key DROP NOT NULL,
  ALTER COLUMN original_name DROP NOT NULL,
  ALTER COLUMN content_type DROP NOT NULL,
  ALTER COLUMN file_size DROP NOT NULL,
  ALTER COLUMN uploaded_by DROP NOT NULL,
  ADD COLUMN stored_file_id BIGINT UNIQUE,
  ADD CONSTRAINT learning_material_files_school_stored_file_fkey
    FOREIGN KEY (school_id, stored_file_id)
    REFERENCES public.stored_files(school_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT learning_material_files_content_reference_check
    CHECK (storage_key IS NOT NULL OR stored_file_id IS NOT NULL);

ALTER TABLE public.assignment_attachments
  ALTER COLUMN storage_key DROP NOT NULL,
  ALTER COLUMN original_name DROP NOT NULL,
  ALTER COLUMN content_type DROP NOT NULL,
  ALTER COLUMN file_size DROP NOT NULL,
  ALTER COLUMN uploaded_by DROP NOT NULL,
  ADD COLUMN stored_file_id BIGINT UNIQUE,
  ADD CONSTRAINT assignment_attachments_school_stored_file_fkey
    FOREIGN KEY (school_id, stored_file_id)
    REFERENCES public.stored_files(school_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT assignment_attachments_content_reference_check
    CHECK (storage_key IS NOT NULL OR stored_file_id IS NOT NULL);

ALTER TABLE public.assignment_submission_files
  ALTER COLUMN storage_key DROP NOT NULL,
  ALTER COLUMN original_name DROP NOT NULL,
  ALTER COLUMN content_type DROP NOT NULL,
  ALTER COLUMN file_size DROP NOT NULL,
  ADD COLUMN stored_file_id BIGINT UNIQUE,
  ADD CONSTRAINT assignment_submission_files_school_stored_file_fkey
    FOREIGN KEY (school_id, stored_file_id)
    REFERENCES public.stored_files(school_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT assignment_submission_files_content_reference_check
    CHECK (storage_key IS NOT NULL OR stored_file_id IS NOT NULL);

CREATE INDEX stored_files_school_created_idx
  ON public.stored_files (school_id, created_at DESC);

CREATE TABLE public.file_storage_migration_progress (
  source_table TEXT NOT NULL CHECK (source_table IN (
    'learning_material_files', 'assignment_attachments', 'assignment_submission_files'
  )),
  source_file_id BIGINT NOT NULL,
  source_storage_key TEXT NOT NULL,
  school_id INTEGER NOT NULL REFERENCES public.schools(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','FAILED','VERIFIED')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  source_file_size BIGINT,
  source_sha256 TEXT,
  target_stored_file_id BIGINT REFERENCES public.stored_files(id) ON DELETE SET NULL,
  target_sha256 TEXT,
  last_error TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (source_table, source_file_id)
);

CREATE INDEX file_storage_migration_progress_status_idx
  ON public.file_storage_migration_progress (status, source_table, source_file_id);

ALTER TABLE public.stored_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stored_files FORCE ROW LEVEL SECURITY;
CREATE POLICY stored_files_school_scope ON public.stored_files
  FOR ALL
  USING (
    school_id = NULLIF(current_setting('app.school_id', TRUE), '')::INTEGER
    AND current_setting('app.role', TRUE) IN ('admin','teacher','student')
  )
  WITH CHECK (
    school_id = NULLIF(current_setting('app.school_id', TRUE), '')::INTEGER
    AND uploaded_by = NULLIF(current_setting('app.user_id', TRUE), '')::INTEGER
    AND current_setting('app.role', TRUE) IN ('admin','teacher','student')
  );

CREATE FUNCTION public.assert_stored_file_association()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  file_id BIGINT;
  association_count INTEGER;
BEGIN
  IF TG_TABLE_NAME = 'stored_files' THEN
    file_id := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
    file_id := OLD.stored_file_id;
  ELSE
    IF OLD.stored_file_id IS NOT DISTINCT FROM NEW.stored_file_id THEN
      RETURN NULL;
    END IF;
    file_id := OLD.stored_file_id;
  END IF;

  IF file_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.stored_files WHERE id = file_id
  ) THEN
    RETURN NULL;
  END IF;

  SELECT COUNT(*) INTO association_count
  FROM (
    SELECT stored_file_id FROM public.learning_material_files WHERE stored_file_id = file_id
    UNION ALL
    SELECT stored_file_id FROM public.assignment_attachments WHERE stored_file_id = file_id
    UNION ALL
    SELECT stored_file_id FROM public.assignment_submission_files WHERE stored_file_id = file_id
  ) associations;
  IF association_count <> 1 THEN
    RAISE EXCEPTION 'Stored file % must be linked to exactly one file record.', file_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.assert_stored_file_association() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.assert_stored_file_association() TO mccarthy_runtime_70aef860;

CREATE CONSTRAINT TRIGGER stored_files_association_required
  AFTER INSERT ON public.stored_files
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.assert_stored_file_association();
CREATE CONSTRAINT TRIGGER learning_material_files_stored_file_required
  AFTER UPDATE OF stored_file_id OR DELETE ON public.learning_material_files
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.assert_stored_file_association();
CREATE CONSTRAINT TRIGGER assignment_attachments_stored_file_required
  AFTER UPDATE OF stored_file_id OR DELETE ON public.assignment_attachments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.assert_stored_file_association();
CREATE CONSTRAINT TRIGGER assignment_submission_files_stored_file_required
  AFTER UPDATE OF stored_file_id OR DELETE ON public.assignment_submission_files
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.assert_stored_file_association();

DO $$
DECLARE runtime_role TEXT := 'mccarthy_runtime_70aef860';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = runtime_role) THEN
    RAISE EXCEPTION 'Expected restricted runtime role % was not found.', runtime_role;
  END IF;
  EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE public.stored_files,public.file_storage_migration_progress FROM %I', runtime_role);
  EXECUTE format('GRANT SELECT,INSERT,DELETE ON public.stored_files TO %I', runtime_role);
  EXECUTE format('GRANT DELETE ON TABLE public.learning_material_files,public.assignment_attachments,public.assignment_submission_files TO %I', runtime_role);
  EXECUTE format('GRANT USAGE,SELECT ON SEQUENCE public.stored_files_id_seq TO %I', runtime_role);
END $$;

INSERT INTO public.app_schema_migrations (migration_name)
VALUES ('20261208_postgres_file_storage')
ON CONFLICT (migration_name) DO NOTHING;

COMMIT;
