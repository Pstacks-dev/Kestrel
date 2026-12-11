-- Extend provider_id checks to the instant / zero-credential providers.
-- Names are discovered so this works whether the constraint was created
-- inline (023/024) or via the reconcile migration (029).

do $$ declare r record; begin
  for r in
    select con.conname, con.conrelid::regclass::text as tbl
    from pg_constraint con
    where con.conname like '%provider_id%check%'
      and con.conrelid in (
        'public.hosting_provider_connections'::regclass,
        'public.managed_hosting_resources'::regclass,
        'public.managed_hosting_deployments'::regclass
      )
  loop
    execute format('alter table %s drop constraint if exists %I', r.tbl, r.conname);
  end loop;
end $$;

alter table public.hosting_provider_connections
  add constraint hosting_provider_connections_provider_id_check
  check (provider_id in (
    'render','railway','flyio','google-cloud-run','aws-ecs-express',
    'digitalocean-app-platform','heroku','vercel','netlify','cloudflare-pages',
    'github-pages','surge','koyeb','deno-deploy','huggingface-spaces'
  ));

alter table public.managed_hosting_resources
  add constraint managed_hosting_resources_provider_id_check
  check (provider_id in (
    'render','railway','flyio','google-cloud-run','aws-ecs-express',
    'digitalocean-app-platform','heroku','vercel','netlify','cloudflare-pages',
    'github-pages','surge','koyeb','deno-deploy','huggingface-spaces'
  ));

alter table public.managed_hosting_deployments
  add constraint managed_hosting_deployments_provider_id_check
  check (provider_id in (
    'render','railway','flyio','google-cloud-run','aws-ecs-express',
    'digitalocean-app-platform','heroku','vercel','netlify','cloudflare-pages',
    'github-pages','surge','koyeb','deno-deploy','huggingface-spaces'
  ));
