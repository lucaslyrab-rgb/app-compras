-- Consulta dos rascunhos por conferência e relatório por período.
CREATE INDEX IF NOT EXISTS audit_conf_input_draft_entity_idx
  ON audit_events (entity_id, actor_id, created_at DESC)
  WHERE action = 'store_delivery_conference.input_draft';

CREATE INDEX IF NOT EXISTS audit_conf_input_draft_period_idx
  ON audit_events (created_at DESC)
  WHERE action = 'store_delivery_conference.input_draft';
