process.env.NODE_ENV = 'test';
process.env.CACHE_DIR = require('fs').mkdtempSync(
  require('path').join(require('os').tmpdir(), 'arion-cache-'),
);
process.env.MIN_APP_VERSION = '1.0.0';
process.env.MIN_APP_BUILD_NUMBER = '2';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  getServers,
  _private: {
    compareVersions,
    isClientBuildAllowed,
    countryMatches,
    processServers,
    recordServerFailure,
    getHealthPenalty,
    selectServersForMode,
    buildTargetBalancedList,
    isTargetCountryServer,
    setNoStoreHeaders,
    setServerListCacheHeaders,
    saveDiskServerCache,
    loadDiskServerCache,
  },
} = require('../controllers/serverController');

const encodeConfig = (ip, protocol = 'tcp', port = 443) => {
  return Buffer.from(`client\nproto ${protocol}\nremote ${ip} ${port}\n`).toString(
    'base64',
  );
};

const record = ({
  ip,
  country = 'United States',
  code = 'US',
  speed = 100_000_000,
  ping = 40,
  uptime = 3_600_000,
  sessions = 3,
  host = 'vpn-test',
  protocol = 'tcp',
} = {}) => ({
  '#HostName': host,
  IP: ip,
  CountryLong: country,
  CountryShort: code,
  Speed: String(speed),
  Ping: String(ping),
  Uptime: String(uptime),
  NumVpnSessions: String(sessions),
  OpenVPN_ConfigData_Base64: encodeConfig(ip, protocol),
});

const mockResponse = () => {
  return {
    statusCode: null,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    setHeader(key, value) {
      this.headers[key] = value;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
};

test('compareVersions gates outdated clients', () => {
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0+2', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.1', '1.0.0'), 1);
  assert.equal(compareVersions('0.9.9', '1.0.0'), -1);
  assert.equal(compareVersions(undefined, '1.0.0'), -1);
});

test('isClientBuildAllowed gates same-version old build numbers', () => {
  assert.equal(
    isClientBuildAllowed({ clientVersion: '1.0.0', clientBuild: '1' }),
    false,
  );
  assert.equal(
    isClientBuildAllowed({ clientVersion: '1.0.0', clientBuild: '2' }),
    true,
  );
  assert.equal(
    isClientBuildAllowed({ clientVersion: '1.0.1', clientBuild: '1' }),
    true,
  );
});

test('processServers filters blocklist, udp, and weak rows', () => {
  const servers = processServers([
    record({ ip: '1.1.1.1', country: 'United States', code: 'US' }),
    record({ ip: '2.2.2.2', country: 'Romania', code: 'RO' }),
    record({ ip: '3.3.3.3', protocol: 'udp' }),
    record({ ip: '4.4.4.4', speed: 100 }),
    record({ ip: '5.5.5.5', ping: 1200 }),
    record({ ip: '6.6.6.6', uptime: 10_000 }),
  ]);

  assert.equal(servers.length, 1);
  assert.equal(servers[0].ipAddress, '1.1.1.1');
  assert.equal(servers[0].source, 'vpngate');
  assert.equal(servers[0].isPremium, false);
});

test('mode=best returns globally best servers first', () => {
  const servers = processServers([
    record({ ip: '1.1.1.1', speed: 10_000_000, ping: 200 }),
    record({ ip: '2.2.2.2', speed: 250_000_000, ping: 20 }),
  ]);

  const selected = selectServersForMode(servers, {
    mode: 'best',
    spread: 'false',
  });
  assert.equal(selected.mode, 'best');
  assert.equal(selected.data[0].ipAddress, '2.2.2.2');
});

test('reported failures temporarily penalize unhealthy servers', () => {
  const servers = processServers([
    record({ ip: '5.5.5.5', speed: 250_000_000, ping: 20 }),
    record({ ip: '6.6.6.6', speed: 100_000_000, ping: 40 }),
  ]);

  recordServerFailure({
    ipAddress: '5.5.5.5',
    reason: 'timeout',
    country: 'United States',
  });

  assert.ok(getHealthPenalty('5.5.5.5') > 0);

  const selected = selectServersForMode(servers, {
    mode: 'best',
    spread: 'false',
  });
  assert.equal(selected.data[0].ipAddress, '6.6.6.6');
  assert.equal(selected.data[1].healthPenalty > 0, true);
});

test('country filter accepts country code and country name', () => {
  const servers = processServers([
    record({ ip: '1.1.1.1', country: 'United States', code: 'US' }),
    record({ ip: '2.2.2.2', country: 'Japan', code: 'JP' }),
  ]);

  assert.equal(countryMatches(servers[0], 'US'), true);
  assert.equal(countryMatches(servers[1], 'Japan'), true);

  const selected = selectServersForMode(servers, {
    mode: 'country',
    country: 'US',
  });
  assert.equal(selected.data.length, 1);
  assert.equal(selected.data[0].countryCode, 'US');
});

test('mode=arion balances Japan and Korea and excludes other countries', () => {
  const servers = processServers([
    record({ ip: '1.1.1.1', country: 'Japan', code: 'JP', speed: 250_000_000 }),
    record({ ip: '2.2.2.2', country: 'Japan', code: 'JP', speed: 200_000_000 }),
    record({ ip: '3.3.3.3', country: 'Korea Republic of', code: 'KR', speed: 240_000_000 }),
    record({ ip: '4.4.4.4', country: 'Korea Republic of', code: 'KR', speed: 190_000_000 }),
    record({ ip: '5.5.5.5', country: 'United States', code: 'US', speed: 500_000_000 }),
  ]);

  const selected = selectServersForMode(servers, {
    mode: 'arion',
    limit: '4',
    spread: 'false',
  });

  assert.equal(selected.mode, 'arion');
  assert.equal(selected.country, 'JP,KR');
  assert.equal(selected.data.length, 4);
  assert.deepEqual(
    selected.data.map((server) => server.countryCode),
    ['JP', 'KR', 'JP', 'KR'],
  );
  assert.equal(selected.data.some((server) => server.countryCode === 'US'), false);
});

test('target balanced list uses health penalties before interleaving', () => {
  const servers = processServers([
    record({ ip: '10.0.0.1', country: 'Japan', code: 'JP', speed: 300_000_000, ping: 10 }),
    record({ ip: '10.0.0.2', country: 'Japan', code: 'JP', speed: 250_000_000, ping: 20 }),
    record({ ip: '10.0.0.3', country: 'Korea Republic of', code: 'KR', speed: 260_000_000, ping: 20 }),
  ]);

  recordServerFailure({
    ipAddress: '10.0.0.1',
    reason: 'connect_failed',
    country: 'Japan',
  });

  const selected = buildTargetBalancedList(servers, {
    limit: 3,
    spread: false,
  });

  assert.equal(isTargetCountryServer(selected[0]), true);
  assert.equal(selected[0].countryCode, 'JP');
  assert.equal(selected[0].ipAddress, '10.0.0.2');
});

test('disk cache stores and reloads last-good servers', async () => {
  const servers = processServers([
    record({ ip: '8.8.8.8', country: 'Canada', code: 'CA' }),
  ]);

  await saveDiskServerCache(servers, 'csv');
  const loaded = await loadDiskServerCache();

  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].ipAddress, '8.8.8.8');
});

test('getServers returns updateRequired before fetching for old clients', async () => {
  const req = { query: { version: '0.0.1' } };
  const res = mockResponse();

  await getServers(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, false);
  assert.equal(res.body.updateRequired, true);
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('server list responses include CDN cache headers', () => {
  const res = mockResponse();
  setServerListCacheHeaders(res, { mode: 'default' });

  assert.match(res.headers['Cache-Control'], /s-maxage=1800/);
  assert.equal(res.headers['CDN-Cache-Control'], 'public, max-age=1800');
  assert.equal(res.headers['Cloudflare-CDN-Cache-Control'], 'public, max-age=1800');
});

test('Smart Route responses use shorter CDN cache TTL', () => {
  const res = mockResponse();
  setServerListCacheHeaders(res, { mode: 'best' });

  assert.match(res.headers['Cache-Control'], /s-maxage=300/);
  assert.equal(res.headers['CDN-Cache-Control'], 'public, max-age=300');
});

test('Arion balanced responses use shorter CDN cache TTL', () => {
  const res = mockResponse();
  setServerListCacheHeaders(res, { mode: 'arion' });

  assert.match(res.headers['Cache-Control'], /s-maxage=300/);
  assert.equal(res.headers['CDN-Cache-Control'], 'public, max-age=300');
});

test('user-specific routes can be marked no-store', () => {
  const res = mockResponse();
  setNoStoreHeaders(res);

  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['CDN-Cache-Control'], 'no-store');
  assert.equal(res.headers['Cloudflare-CDN-Cache-Control'], 'no-store');
});

test('selectServersForMode filters by remotePort 443 when firewallBypass is true', () => {
  const servers = [
    { ipAddress: '1.1.1.1', remotePort: 443, reliability: 80, country: 'Japan', countryCode: 'JP' },
    { ipAddress: '2.2.2.2', remotePort: 1194, reliability: 90, country: 'Japan', countryCode: 'JP' },
  ];

  const selected = selectServersForMode(servers, {
    mode: 'best',
    firewallBypass: 'true',
    spread: 'false',
  });

  assert.equal(selected.data.length, 1);
  assert.equal(selected.data[0].ipAddress, '1.1.1.1');
});

test('selectServersForMode filters out DHCP failures when dpiEvasion is true', () => {
  const servers = [
    { ipAddress: '1.1.1.1', remotePort: 443, reliability: 80, country: 'Japan', countryCode: 'JP' },
    { ipAddress: '2.2.2.2', remotePort: 443, reliability: 90, country: 'Japan', countryCode: 'JP' },
  ];

  recordServerFailure({
    ipAddress: '1.1.1.1',
    reason: 'DHCP negotiation failed',
    country: 'Japan',
  });

  const selected = selectServersForMode(servers, {
    mode: 'best',
    dpiEvasion: 'true',
    spread: 'false',
  });

  assert.equal(selected.data.length, 1);
  assert.equal(selected.data[0].ipAddress, '2.2.2.2');
});
