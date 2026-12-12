-- Express cron endpoints are GET routes. Use pg_net's GET helper so the
-- scheduled requests reach the existing authenticated handlers.
-- No-op where pg_cron/pg_net/vault are unavailable (plain/embedded Postgres);
-- see migration 030.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_net')
     and exists (select 1 from pg_namespace where nspname = 'vault') then
    execute $q$
      select cron.unschedule(jobid)
      from cron.job
      where jobname in ('kestrel-managed-deployments', 'kestrel-lease-recovery')
    $q$;

    execute $q$
      select cron.schedule(
        'kestrel-managed-deployments',
        '* * * * *',
        $job$
          select net.http_get(
            url := (select decrypted_secret from vault.decrypted_secrets where name = 'kestrel_api_url')
                   || '/api/cron/managed-deployments',
            headers := jsonb_build_object(
              'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'kestrel_cron_secret')
            ),
            timeout_milliseconds := 10000
          );
        $job$
      )
    $q$;

    execute $q$
      select cron.schedule(
        'kestrel-lease-recovery',
        '* * * * *',
        $job$
          select net.http_get(
            url := (select decrypted_secret from vault.decrypted_secrets where name = 'kestrel_api_url')
                   || '/api/cron/recovery',
            headers := jsonb_build_object(
              'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'kestrel_cron_secret')
            ),
            timeout_milliseconds := 10000
          );
        $job$
      )
    $q$;
  end if;
end
$$;
