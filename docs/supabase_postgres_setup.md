# Render Backend + Supabase Postgres

This backend can store Arion Time Bank / Route Boost reward state in Supabase
Postgres. If `DATABASE_URL` is not configured, it keeps using the local
`.cache/rewards.json` fallback.

## 1. Create Supabase Database

1. Open Supabase and create a new project.
2. Go to Project Settings > Database.
3. Copy the pooled Postgres connection string.
4. Use the URI/connection-string format, not separate host/user fields.

## 2. Add Render Environment Variables

In the Render service for `antigravity-vpn-api`, add:

```env
DATABASE_URL=postgresql://postgres...your-supabase-pooled-url...
DATABASE_SSL=true
DATABASE_POOL_MAX=5
```

Keep your existing reward variables too:

```env
MAX_REWARDED_ADS_PER_DAY=8
DEFAULT_REWARD_MINUTES=15
REWARD_SESSION_TTL_MS=900000
ADMOB_REWARDED_AD_UNIT_ID=ca-app-pub-9675623947509274/2025925938
```

## 3. Deploy

After these variables are saved, redeploy the Render backend. On first reward
request, the backend automatically creates these tables:

- `arion_reward_users`
- `arion_reward_sessions`
- `arion_reward_daily_usage`
- `arion_reward_transactions`

## 4. Verify

Open this endpoint after deploy:

```text
https://antigravity-vpn-api.onrender.com/api/v1/rewards/status?installId=test_user_1234567890
```

Expected result should include:

```json
{
  "success": true,
  "store": "postgres"
}
```

If `store` is missing, Render is still using the JSON fallback, which usually
means `DATABASE_URL` was not saved or the service was not redeployed.
