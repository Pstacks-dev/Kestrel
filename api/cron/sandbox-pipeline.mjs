// Dedicated Vercel function for the sandbox pipeline tick.
// Vercel Cron (or Supabase pg_cron via migration 044) invokes /api/cron/sandbox-pipeline;
// queued jobs are dispatched into ephemeral Vercel Sandbox microVMs, no worker host needed.
import app from '../../server/control-plane.mjs';
export default app;
