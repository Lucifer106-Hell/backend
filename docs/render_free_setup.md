# Render Free Setup

Recommended current setup:

```text
Arion app -> Render free backend -> Supabase Postgres
```

This keeps the backend simple while Supabase stores Time Bank / Route Boost
state persistently.

## Free-Hour Strategy

Render free gives a small monthly pool of free instance hours. One service can
fit, but the margin is tight in 31-day months.

This repo includes a cheap GitHub Actions keep-alive workflow that pings only:

```text
/health
```

It does not warm `/api/v1/servers`, so it keeps Render awake without repeatedly
fetching VPNGate data.

Default Render-friendly settings:

```env
PREWARM_SERVER_CACHE_ON_STARTUP=false
ENABLE_BACKGROUND_CACHE_REFRESH=false
```

With these defaults:

- `/health` does not warm the VPNGate cache.
- Startup does not immediately fetch VPNGate.
- Server list cache refreshes on demand when `/api/v1/servers` is requested.
- Rewards stay persistent because `DATABASE_URL` points to Supabase.

## 24-Hour Mode

The keep-alive workflow runs every 10 minutes and keeps the backend awake 24/7.
This is okay for one free Render web service:

```text
31 days x 24 hours = 744 hours
Render free limit = 750 hours
```

Do not add another free web service or preview service in the same Render
workspace unless you are ready to upgrade, because the free-hour margin is small.

## Render Environment Variables

Keep these on Render:

```env
NODE_ENV=production
DATABASE_URL=YOUR_SUPABASE_POSTGRES_URL
DATABASE_SSL=true
DATABASE_POOL_MAX=5
MAX_REWARDED_ADS_PER_DAY=8
DEFAULT_REWARD_MINUTES=15
REWARD_SESSION_TTL_MS=900000
ADMOB_REWARDED_AD_UNIT_ID=ca-app-pub-9675623947509274/2025925938
```

Optional for always-warmer behavior:

```env
PREWARM_SERVER_CACHE_ON_STARTUP=true
ENABLE_BACKGROUND_CACHE_REFRESH=true
```

Use those only when you accept higher free-hour usage.

## Verify

```text
https://antigravity-vpn-api.onrender.com/health
https://antigravity-vpn-api.onrender.com/api/v1/rewards/status?installId=test_user_1234567890
```

The reward status response should include:

```json
"store": "postgres"
```
