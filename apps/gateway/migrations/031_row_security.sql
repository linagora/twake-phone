-- A role reads and writes the rows of the tenant its transaction names (app.org_id), and none without one. nullif: the
-- setting reads '' and no longer NULL once a transaction of the connection has set it.
-- Not FORCE: the owner of the tables keeps every row, for the migrations, the periodic jobs and pg_dump.
-- A Gateway may still serve: a table it holds stops this migration, which the next start tries again, rather than
-- keep its requests waiting on the tables already locked.
SET LOCAL lock_timeout = '500ms';
DO $$
DECLARE
  name text;
  own  text;
BEGIN
  FOREACH name IN ARRAY ARRAY[
    'call_flow_configs', 'call_history', 'conferences', 'direct_numbers', 'history_erased_calls', 'history_erasures',
    'number_changes', 'operator_cdrs', 'operator_state', 'outbound_policies', 'provider_configs', 'push_subscriptions',
    'recordings', 'sip_credentials', 'site_members', 'sites', 'supervision_log', 'telephony_alerts',
    'tenant_integrations', 'trunk_configs', 'user_mappings', 'user_presence', 'visio_people', 'visios',
    'voicemail_transcripts', 'webhook_deliveries', 'webhook_domains', 'webhook_sends', 'webhook_state',
    'webhook_subscriptions', 'ws_tickets'
  ] LOOP
    -- The people of a visio have the tenant of their visio, itself read through its policy.
    own := CASE name
      WHEN 'visio_people' THEN 'EXISTS (SELECT 1 FROM visios v WHERE v.old_room = visio_people.old_room)'
      ELSE 'tenant_id = nullif(current_setting(''app.org_id'', true), '''')'
    END;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY tenant_rows ON %I USING (%s) WITH CHECK (%s)', name, own, own);
  END LOOP;
END $$;
