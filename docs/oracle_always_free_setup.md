# Oracle Always Free Backend Setup

Recommended shape:

```text
Arion app -> Cloudflare DNS/cache -> Oracle Always Free VM -> Supabase Postgres
```

Use Oracle for the Node backend runtime and keep Supabase for persistent reward
storage.

## 1. Create The VM

In Oracle Cloud:

1. Go to Compute > Instances > Create instance.
2. Image: Ubuntu 24.04 LTS or Ubuntu 22.04 LTS.
3. Shape: Ampere A1 Flex if available.
4. Starting size: 1 OCPU, 2-4 GB RAM.
5. Add your SSH public key.
6. Create the instance.

Keep resource usage within Oracle Always Free limits. Oracle docs say Always
Free resources do not expire, but idle Always Free compute instances may be
reclaimed.

## 2. Open Network Ports

In Oracle Cloud:

1. Open the instance subnet.
2. Go to Security List or Network Security Group.
3. Add ingress rules:

```text
TCP 22 from your IP
TCP 80 from 0.0.0.0/0
TCP 443 from 0.0.0.0/0
```

On the VM, also allow the OS firewall:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
```

## 3. Install Runtime

SSH into the VM:

```bash
ssh ubuntu@YOUR_ORACLE_PUBLIC_IP
```

Install Node.js, Git, Nginx, and PM2:

```bash
sudo apt update
sudo apt install -y git nginx curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2
```

## 4. Deploy Backend

```bash
git clone https://github.com/krish106/vpn-backend.git
cd vpn-backend
npm ci --omit=dev
cp .env.example .env
nano .env
```

Set at least:

```env
NODE_ENV=production
PORT=5000
CACHE_DIR=.cache
DATABASE_URL=YOUR_SUPABASE_POSTGRES_URL
DATABASE_SSL=true
DATABASE_POOL_MAX=5
MAX_REWARDED_ADS_PER_DAY=8
DEFAULT_REWARD_MINUTES=15
REWARD_SESSION_TTL_MS=900000
ADMOB_REWARDED_AD_UNIT_ID=ca-app-pub-9675623947509274/2025925938
```

Never commit `.env`.

Start the backend:

```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
```

Run the command PM2 prints after `pm2 startup`.

## 5. Configure Nginx

Create:

```bash
sudo nano /etc/nginx/sites-available/arion-vpn-api
```

Paste:

```nginx
server {
    listen 80;
    server_name api.kzovalabs.com;

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Enable it:

```bash
sudo ln -s /etc/nginx/sites-available/arion-vpn-api /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

## 6. Add Cloudflare DNS

In Cloudflare DNS:

```text
Type: A
Name: api
Value: YOUR_ORACLE_PUBLIC_IP
Proxy: ON
```

Create a Cloudflare Cache Rule for public server-list responses:

```text
If:
  hostname equals api.kzovalabs.com
  and URI path starts with /api/v1/servers
  and request method equals GET
Then:
  Cache eligible / Cache everything
  Edge TTL: Respect origin headers
```

Do not cache:

```text
/api/v1/rewards/*
/api/v1/servers/report-failure
```

The backend already sends `no-store` for those routes.

## 7. Test

```bash
curl http://127.0.0.1:5000/health
curl https://api.kzovalabs.com/health
curl "https://api.kzovalabs.com/api/v1/rewards/status?installId=test_user_1234567890"
```

The reward status response should include:

```json
"store": "postgres"
```

## 8. Update App Backend URL

After testing, update the Flutter app backend URL to:

```text
https://api.kzovalabs.com
```

Keep the Render backend alive as backup until Oracle has been stable for a few
days.
