-- Schedule the sandbox pipeline tick every minute via pg_cron + pg_net,
-- matching migrations 030/032. The endpoint dispatches queued jobs into
-- ephemeral Vercel Sandbox microVMs and polls running commands, so CI
-- needs no persistent worker host. Vault secrets are provisioned separately
-- (kestrel_api_url, kestrel_cron_secret) and never embedded here.
select cron.unschedule(jobid)
from cron.job
where jobname = 'kestrel-sandbox-pipeline';

select cron.schedule(
  'kestrel-sandbox-pipeline',
  '* * * * *',
  $job$
    select net.http_get(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'kestrel_api_url')
             || '/api/cron/sandbox-pipeline',
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'kestrel_cron_secret')
      ),
      timeout_milliseconds := 10000
    );
  $job$
);
