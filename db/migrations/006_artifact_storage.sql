-- Private storage bucket for build artifacts. All access is mediated by Kestrel.
-- Skipped on plain Postgres without a storage schema (embedded/local database).
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    insert into storage.buckets (id, name, public, file_size_limit)
    values ('kestrel-artifacts', 'kestrel-artifacts', false, 104857600)
    on conflict (id) do update set public = false, file_size_limit = 104857600;
  end if;
end
$$;

alter table public.artifacts
  add column if not exists content_type text not null default 'application/octet-stream';
