-- Keep the Data API (PostgREST) connection pool warm so it doesn't wedge over quiet weekends (29.11.2026).
-- THE WEEKEND BUG: Fri/Sat have almost no dashboard traffic, so PostgREST's pooled DB connections sit idle, the
-- platform reaps them, and PostgREST then holds dead connections it doesn't notice -> every query hangs -> the whole
-- dashboard + the timer + the inbox reader freeze until someone restarts the project. On weekdays the constant clicker
-- traffic keeps the pool connections alive, so it never happens then.
-- FIX: a light read-only ping to the REST API every 4 minutes keeps those connections active. The anon key is public
-- (it already ships in index.html). If this ever needs removing: select cron.unschedule('cms-keepalive');
select cron.schedule('cms-keepalive', '*/4 * * * *', $job$
  select net.http_get(
    url := 'https://pqlfvflccwccgsakovcj.supabase.co/rest/v1/cms_switches?select=channel&limit=1',
    headers := jsonb_build_object(
      'apikey', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBxbGZ2ZmxjY3djY2dzYWtvdmNqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQ1MDM1MjcsImV4cCI6MjExMDA3OTUyN30.LAR91YTi7rz_QT3SO1fQGW6DD_pZEnrwlmqAyBkrpis',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBxbGZ2ZmxjY3djY2dzYWtvdmNqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQ1MDM1MjcsImV4cCI6MjExMDA3OTUyN30.LAR91YTi7rz_QT3SO1fQGW6DD_pZEnrwlmqAyBkrpis'
    )
  );
$job$);
