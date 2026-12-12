-- Plain-Postgres compatibility: several migrations grant to Supabase's
-- built-in roles (anon, authenticated, service_role), which do not exist on
-- stock Postgres. Create them (NOLOGIN — the app connects as the owner and
-- RLS/function grants only need the role to exist) so those migrations are
-- valid everywhere. On Supabase the roles already exist and this is a no-op.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end
$$;
