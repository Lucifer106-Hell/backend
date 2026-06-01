# Google Cloud Run + Cloudflare Cache

Recommended production shape:

```text
Arion app -> Cloudflare cache -> Google Cloud Run -> Supabase Postgres
```

Cloudflare should cache only public server-list responses. Reward, Time Bank,
SSV, and failure-report routes must never be cached.

## Backend Cache Headers

The backend now sends cache headers for:

- `GET /api/v1/servers`
- `GET /api/v1/servers/raw`

Defaults:

```env
SERVER_LIST_BROWSER_MAX_AGE_SECONDS=60
SERVER_LIST_CDN_MAX_AGE_SECONDS=1800
SMART_ROUTE_CDN_MAX_AGE_SECONDS=300
SERVER_LIST_STALE_WHILE_REVALIDATE_SECONDS=3600
```

`mode=best` uses the shorter Smart Route CDN TTL so one cached shuffle does not
pin every user to the same top server for too long.

The backend sends `no-store` for:

- `POST /api/v1/servers/report-failure`
- `/api/v1/rewards/*`

## Deploy To Cloud Run

Create a Google Cloud project with billing enabled, then deploy from this
backend folder:

```bash
gcloud auth login
gcloud config set project YOUR_PROJECT_ID
gcloud run deploy arion-vpn-api \
  --source . \
  --region us-east1 \
  --allow-unauthenticated \
  --memory 512Mi \
  --cpu 1 \
  --concurrency 80 \
  --min-instances 0 \
  --max-instances 5 \
  --set-env-vars NODE_ENV=production,CACHE_DIR=/tmp/arion-cache,DATABASE_SSL=true,DATABASE_POOL_MAX=5
```

Add secret values like `DATABASE_URL`, `API_KEY`, and
`GOOGLE_SERVICE_ACCOUNT_JSON` in the Cloud Run console or Secret Manager.
Do not paste secrets into Git.

Good starting settings:

```text
Region: us-east1
Min instances: 0
Max instances: 3-5
Memory: 512 MiB
CPU: 1
Concurrency: 50-80
```

`us-east1` is a good fit if your Supabase pooler is in US East. If you later
move Supabase nearer India, choose the nearest Cloud Run region too.

## Put Cloudflare In Front

Best domain:

```text
api.kzovalabs.com
```

1. In Cloud Run, map the custom domain to `api.kzovalabs.com`.
2. In Cloudflare DNS, add the DNS record Google gives you.
3. Enable the orange cloud proxy.
4. Create a Cloudflare Cache Rule:

```text
If:
  hostname equals api.kzovalabs.com
  and URI path starts with /api/v1/servers
  and request method equals GET
Then:
  Eligible for cache / Cache everything
  Edge TTL: Respect origin headers
  Browser TTL: Respect origin headers
```

5. Create or confirm a bypass/no-cache rule for:

```text
/api/v1/rewards/*
/api/v1/servers/report-failure
```

## App URL

After testing, point the app backend URL to:

```text
https://api.kzovalabs.com
```

Keep the old Render URL live as a backup until Cloud Run has been stable for a
few days.
