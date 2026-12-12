-- Keep SECURITY DEFINER membership helpers out of the exposed public API schema.
-- Existing RLS policy dependencies follow ALTER FUNCTION ... SET SCHEMA automatically.
create schema if not exists private;

alter function public.is_org_member(uuid) set schema private;
alter function public.is_org_admin(uuid) set schema private;

-- RLS policies execute these helpers as the requesting authenticated role.
-- Do not grant anon or PUBLIC execution, and do not expose the private schema
-- through PostgREST's exposed-schema configuration.
-- Role grants are guarded: anon/authenticated/service_role are Supabase
-- built-ins and may not exist on plain Postgres. Migrations run in order and
-- 045 creates the roles later, so guard here instead of failing early.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on schema private from public, anon';
    execute 'revoke all on function private.is_org_member(uuid) from public, anon, authenticated';
    execute 'revoke all on function private.is_org_admin(uuid) from public, anon, authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated')
     and exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant usage on schema private to authenticated, service_role';
    execute 'grant execute on function private.is_org_member(uuid) to authenticated, service_role';
    execute 'grant execute on function private.is_org_admin(uuid) to authenticated, service_role';
  end if;
end
$$;
