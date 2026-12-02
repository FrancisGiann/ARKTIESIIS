-- Keep discarded Drafts and their history while releasing their active complete-LRN uniqueness slot.
ALTER TABLE pre_enrollments
  DROP INDEX UQ_pre_enrollment_year_lrn,
  DROP COLUMN complete_lrn,
  ADD COLUMN complete_lrn VARCHAR(12) GENERATED ALWAYS AS
    (CASE WHEN status <> 'discarded' AND lrn REGEXP '^[0-9]{12}$' THEN lrn ELSE NULL END) STORED,
  ADD CONSTRAINT UQ_pre_enrollment_year_lrn UNIQUE (school_year, complete_lrn),
  DROP CONSTRAINT CK_pre_enrollment_status,
  ADD CONSTRAINT CK_pre_enrollment_status CHECK (status IN ('draft', 'ready_for_registrar', 'enrollment_started', 'discarded'));

ALTER TABLE pre_enrollment_events
  DROP CONSTRAINT CK_pre_enrollment_event_type,
  ADD CONSTRAINT CK_pre_enrollment_event_type
    CHECK (event_type IN ('created', 'updated', 'submitted_ready', 'enrollment_started', 'discarded'));
