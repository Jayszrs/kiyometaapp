-- Keep existing permissive policies, but require an active account as well.
-- These legacy tables previously allowed anonymous SELECT and INSERT.
do $migration$
declare
  table_name text;
begin
  foreach table_name in array array['jobs', 'materials', 'issues'] loop
    if to_regclass(format('public.%I', table_name)) is not null then
      execute format('alter table public.%I enable row level security', table_name);
      execute format('revoke all on table public.%I from anon', table_name);
      if not exists (
        select 1 from pg_policies
        where schemaname = 'public' and tablename = table_name
          and policyname = 'Require active Kiyometa account'
      ) then
        execute format(
          'create policy "Require active Kiyometa account" on public.%I as restrictive for all to public using ((select private.is_active_user())) with check ((select private.is_active_user()))',
          table_name
        );
      end if;
    end if;
  end loop;
end;
$migration$;
