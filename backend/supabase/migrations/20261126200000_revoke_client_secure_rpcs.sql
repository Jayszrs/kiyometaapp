-- The browser now sends these actions through secure-operations. The Edge
-- Function verifies the user session and calls execute_user_operation using
-- the server-only service role. Revoke direct PostgREST execution.
revoke all on function public.record_stock_movement(
  date, text, text, uuid, numeric, numeric, text, text, uuid
) from public, anon, authenticated, service_role;
revoke all on function public.save_production_task_once(
  uuid, uuid, integer, uuid, uuid, text, numeric, text, numeric, numeric,
  timestamptz, uuid
) from public, anon, authenticated, service_role;
revoke all on function public.undo_audit_entry(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.update_own_profile(
  text, text, text, text, text, text, date, text, text
) from public, anon, authenticated, service_role;

grant execute on function public.execute_user_operation(text, uuid, jsonb)
  to service_role;
