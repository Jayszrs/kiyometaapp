-- Username login uses the stable internal email alias in the client.
-- Accounts with a different stored email can enter that email directly.
-- No application code needs this public lookup function after that change.
drop function if exists public.resolve_login_email(text);
