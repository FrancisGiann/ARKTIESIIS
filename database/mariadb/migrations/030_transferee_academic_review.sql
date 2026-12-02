-- Record Front Desk transferee classification, Registrar correction provenance,
-- and versioned prior-school academic reviews separately from current grades.
ALTER TABLE pre_enrollments
  DROP CONSTRAINT CK_pre_enrollment_applicant_kind,
  ADD CONSTRAINT CK_pre_enrollment_applicant_kind
    CHECK (applicant_kind IN ('new', 'continuing', 'readmission', 'transferee'));

CREATE TABLE annual_intake_classification_events (
  id BIGINT AUTO_INCREMENT NOT NULL PRIMARY KEY,
  annual_enrollment_id INT NOT NULL,
  pre_enrollment_id CHAR(36) NOT NULL,
  from_kind VARCHAR(20) NOT NULL,
  to_kind VARCHAR(20) NOT NULL,
  reason VARCHAR(500) NOT NULL,
  changed_by INT NOT NULL,
  changed_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  CONSTRAINT UQ_annual_intake_classification_event_annual UNIQUE (annual_enrollment_id),
  CONSTRAINT UQ_annual_intake_classification_event_annual_id UNIQUE (id, annual_enrollment_id),
  CONSTRAINT UQ_annual_intake_classification_event_context UNIQUE (id, annual_enrollment_id, pre_enrollment_id),
  CONSTRAINT CK_annual_intake_classification_event_kinds CHECK (from_kind = 'new' AND to_kind = 'transferee'),
  CONSTRAINT CK_annual_intake_classification_event_reason CHECK (CHAR_LENGTH(TRIM(reason)) BETWEEN 1 AND 500),
  CONSTRAINT FK_annual_intake_classification_event_annual FOREIGN KEY (annual_enrollment_id) REFERENCES annual_enrollments(id),
  CONSTRAINT FK_annual_intake_classification_event_source FOREIGN KEY (pre_enrollment_id) REFERENCES pre_enrollments(id),
  CONSTRAINT FK_annual_intake_classification_event_actor FOREIGN KEY (changed_by) REFERENCES users(id)
);

CREATE INDEX IX_annual_intake_classification_source
  ON annual_intake_classification_events (pre_enrollment_id, changed_at, id);

CREATE TABLE transferee_academic_review_revisions (
  id BIGINT AUTO_INCREMENT NOT NULL PRIMARY KEY,
  annual_enrollment_id INT NOT NULL,
  review_version INT UNSIGNED NOT NULL,
  source_school VARCHAR(200) NULL,
  source_school_year VARCHAR(20) NULL,
  source_grade_level VARCHAR(80) NULL,
  source_term VARCHAR(80) NULL,
  source_record_reference VARCHAR(160) NULL,
  official_record_complete TINYINT(1) NOT NULL DEFAULT 0,
  review_status VARCHAR(20) NOT NULL DEFAULT 'draft',
  created_by INT NOT NULL,
  approved_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  approved_at DATETIME(3) NULL,
  CONSTRAINT UQ_transferee_academic_review_version UNIQUE (annual_enrollment_id, review_version),
  CONSTRAINT UQ_transferee_academic_review_context UNIQUE (id, annual_enrollment_id, review_version),
  CONSTRAINT CK_transferee_academic_review_version CHECK (review_version > 0),
  CONSTRAINT CK_transferee_academic_review_status CHECK (review_status IN ('draft', 'approved')),
  CONSTRAINT CK_transferee_academic_review_decision CHECK (
    (review_status = 'draft' AND approved_by IS NULL AND approved_at IS NULL) OR
    (review_status = 'approved' AND official_record_complete = 1 AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
  ),
  CONSTRAINT FK_transferee_academic_review_annual FOREIGN KEY (annual_enrollment_id) REFERENCES annual_enrollments(id),
  CONSTRAINT FK_transferee_academic_review_creator FOREIGN KEY (created_by) REFERENCES users(id),
  CONSTRAINT FK_transferee_academic_review_approver FOREIGN KEY (approved_by) REFERENCES users(id)
);

CREATE INDEX IX_transferee_academic_review_latest
  ON transferee_academic_review_revisions (annual_enrollment_id, review_status, review_version);

CREATE TABLE transferee_academic_review_items (
  id BIGINT AUTO_INCREMENT NOT NULL PRIMARY KEY,
  review_revision_id BIGINT NOT NULL,
  source_item_key CHAR(36) NOT NULL,
  subject_name VARCHAR(120) NULL,
  final_grade VARCHAR(40) NULL,
  result_outcome VARCHAR(20) NULL,
  result_basis VARCHAR(24) NULL,
  next_action VARCHAR(24) NULL,
  target_term_number TINYINT NULL,
  no_action_reason VARCHAR(300) NULL,
  CONSTRAINT UQ_transferee_academic_review_item_key UNIQUE (review_revision_id, source_item_key),
  CONSTRAINT CK_transferee_academic_review_item_outcome CHECK (
    result_outcome IS NULL OR result_outcome IN ('passed', 'failed', 'incomplete', 'withdrawn', 'unresolved')
  ),
  CONSTRAINT CK_transferee_academic_review_item_basis CHECK (
    result_basis IS NULL OR result_basis IN ('official_record', 'registrar_judgment')
  ),
  CONSTRAINT CK_transferee_academic_review_item_next_action CHECK (
    next_action IS NULL OR next_action IN ('retake', 'no_further_action')
  ),
  CONSTRAINT CK_transferee_academic_review_item_target_term CHECK (target_term_number IS NULL OR target_term_number BETWEEN 1 AND 3),
  CONSTRAINT CK_transferee_academic_review_item_decision_shape CHECK (
    (result_outcome IS NULL AND result_basis IS NULL AND next_action IS NULL AND target_term_number IS NULL AND no_action_reason IS NULL) OR
    (result_outcome = 'unresolved' AND result_basis IS NULL AND next_action IS NULL AND target_term_number IS NULL AND no_action_reason IS NULL) OR
    (result_outcome IN ('passed', 'failed', 'incomplete', 'withdrawn') AND result_basis IS NOT NULL AND
      ((result_outcome = 'passed' AND next_action IS NULL AND target_term_number IS NULL AND no_action_reason IS NULL) OR
       (result_outcome IN ('failed', 'incomplete', 'withdrawn') AND
          (next_action IS NULL AND target_term_number IS NULL AND no_action_reason IS NULL OR
          next_action = 'retake' AND (target_term_number IS NULL OR target_term_number BETWEEN 1 AND 3) AND no_action_reason IS NULL OR
          next_action = 'no_further_action' AND target_term_number IS NULL))))
  ),
  CONSTRAINT FK_transferee_academic_review_item_revision FOREIGN KEY (review_revision_id)
    REFERENCES transferee_academic_review_revisions(id)
);

CREATE INDEX IX_transferee_academic_review_items_source_key
  ON transferee_academic_review_items (source_item_key, review_revision_id);

ALTER TABLE annual_registrar_handoff_events
  ADD transferee_review_revision_id BIGINT NULL,
  ADD transferee_review_version INT UNSIGNED NULL,
  ADD transferee_classification_event_id BIGINT NULL,
  ADD CONSTRAINT CK_annual_registrar_handoff_transferee_review CHECK (
    (transferee_review_revision_id IS NULL AND transferee_review_version IS NULL) OR
    (transferee_review_revision_id IS NOT NULL AND transferee_review_version > 0)
  ),
  ADD CONSTRAINT FK_annual_registrar_handoff_transferee_review FOREIGN KEY
    (transferee_review_revision_id, annual_enrollment_id, transferee_review_version)
    REFERENCES transferee_academic_review_revisions (id, annual_enrollment_id, review_version),
  ADD CONSTRAINT FK_annual_registrar_handoff_transferee_classification FOREIGN KEY
    (transferee_classification_event_id, annual_enrollment_id)
    REFERENCES annual_intake_classification_events (id, annual_enrollment_id);

ALTER TABLE annual_registrar_confirmations
  ADD transferee_review_revision_id BIGINT NULL,
  ADD transferee_review_version INT UNSIGNED NULL,
  ADD transferee_classification_event_id BIGINT NULL,
  ADD CONSTRAINT CK_annual_registrar_confirmation_transferee_review CHECK (
    (transferee_review_revision_id IS NULL AND transferee_review_version IS NULL) OR
    (transferee_review_revision_id IS NOT NULL AND transferee_review_version > 0)
  ),
  ADD CONSTRAINT FK_annual_registrar_confirmation_transferee_review FOREIGN KEY
    (transferee_review_revision_id, annual_enrollment_id, transferee_review_version)
    REFERENCES transferee_academic_review_revisions (id, annual_enrollment_id, review_version),
  ADD CONSTRAINT FK_annual_registrar_confirmation_transferee_classification FOREIGN KEY
    (transferee_classification_event_id, annual_enrollment_id)
    REFERENCES annual_intake_classification_events (id, annual_enrollment_id);

ALTER TABLE registrar_retake_referrals
  ADD transferee_review_revision_id BIGINT NULL,
  ADD transferee_review_version INT UNSIGNED NULL,
  ADD INDEX IX_registrar_retake_referral_transferee_review (annual_enrollment_id, transferee_review_revision_id),
  ADD CONSTRAINT CK_registrar_retake_referral_transferee_review CHECK (
    (transferee_review_revision_id IS NULL AND transferee_review_version IS NULL) OR
    (transferee_review_revision_id IS NOT NULL AND transferee_review_version > 0)
  ),
  ADD CONSTRAINT FK_registrar_retake_referral_transferee_review FOREIGN KEY
    (transferee_review_revision_id, annual_enrollment_id, transferee_review_version)
    REFERENCES transferee_academic_review_revisions (id, annual_enrollment_id, review_version);

ALTER TABLE registrar_retake_referral_items
  ADD transferee_review_item_key CHAR(36) NULL,
  ADD CONSTRAINT UQ_registrar_retake_item_transferee_source UNIQUE (referral_id, transferee_review_item_key);
