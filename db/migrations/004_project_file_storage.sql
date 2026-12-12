-- Private object storage for project source uploads.
-- All access is mediated by the authenticated Kestrel API; the service key is server-only.
-- On plain Postgres (embedded/local) there is no storage schema; the bucket
-- registration is skipped and object storage is simply not configured.
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    insert into storage.buckets (id, name, public, file_size_limit)
    values ('kestrel-project-files', 'kestrel-project-files', false, 20971520)
    on conflict (id) do update
    set public = false, file_size_limit = 20971520;
  end if;
end
$$;

-- Do not add public object policies. Kestrel's API verifies workspace membership
-- and uses short-lived signed download URLs for authorized project members.
