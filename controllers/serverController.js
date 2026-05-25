const axios = require('axios');
const { parse } = require('csv-parse/sync');

let cachedServers = [];
let lastFetch = 0;
const CACHE_TTL = 30 * 60 * 1000; // 30 minutes

let cachedCsv = '';
let lastCsvFetch = 0;
const CSV_CACHE_TTL = 30 * 60 * 1000; // 30 minutes

// ── Scraper Config ──
const axiosConfig = {
  timeout: 15000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Connection': 'keep-alive'
  }
};

// ── Reliability Scoring Engine ──
const calculateReliabilityScore = (record) => {
  const speed = parseInt(record.Speed) || 0;
  const ping = parseInt(record.Ping) || 999;
  const uptime = parseInt(record.Uptime) || 0;
  const sessions = parseInt(record.NumVpnSessions) || 0;
  const hostName = record['#HostName'] || '';
  const isPublicVpn = hostName.startsWith('public-vpn');

  // Speed score (0-100): Normalize to 100 Mbps cap
  const speedMbps = speed / 1_000_000;
  const speedScore = Math.min(100, (speedMbps / 100) * 100);

  // Ping score (0-100): Lower ping = higher score, cap at 500ms
  const pingScore = Math.max(0, 100 - (ping / 5));

  // Uptime score (0-100): 1+ hours = full score, ramp up linearly
  const uptimeHours = uptime / 3_600_000;
  const uptimeScore = Math.min(100, (uptimeHours / 1) * 100);

  // Session score (0-100): Sweet spot is 1-20 sessions
  // Too many = overloaded, zero = suspicious
  let sessionScore;
  if (sessions === 0) sessionScore = 10;
  else if (sessions <= 5) sessionScore = 90;
  else if (sessions <= 20) sessionScore = 100 - (sessions - 5);
  else if (sessions <= 50) sessionScore = 70 - (sessions - 20);
  else sessionScore = Math.max(10, 40 - (sessions - 50));

  // Public VPN servers get a reliability bonus
  const publicBonus = isPublicVpn ? 15 : 0;

  // Weighted average
  const raw = (speedScore * 0.35) + (pingScore * 0.30) + (uptimeScore * 0.20) + (sessionScore * 0.15) + publicBonus;
  return Math.min(100, Math.max(0, Math.round(raw)));
};

exports.getRawServers = async (req, res) => {
  try {
    if (Date.now() - lastCsvFetch < CSV_CACHE_TTL && cachedCsv.length > 0) {
      res.setHeader('Content-Type', 'text/plain');
      return res.send(cachedCsv);
    }

    console.log("Fetching fresh CSV data from VPNGate...");
    const response = await axios.get('https://www.vpngate.net/api/iphone/', axiosConfig);
    
    if (response.data && response.data.length > 0) {
      cachedCsv = response.data;
      lastCsvFetch = Date.now();
    }

    res.setHeader('Content-Type', 'text/plain');
    res.send(cachedCsv);

  } catch (error) {
    console.error("Error fetching CSV from VPNGate:", error.message);
    if (cachedCsv.length > 0) {
      res.setHeader('Content-Type', 'text/plain');
      return res.send(cachedCsv);
    }
    res.status(500).send("Error fetching server list");
  }
};

const getFlagEmoji = (countryCode) => {
  if (!countryCode || countryCode.length !== 2) return '🏳️';
  const codePoints = countryCode
    .toUpperCase()
    .split('')
    .map(char => 127397 + char.charCodeAt());
  return String.fromCodePoint(...codePoints);
};

const processServers = (records) => {
  const parsedServers = records
    .filter(record => record.OpenVPN_ConfigData_Base64)
    .map(record => {
      let configText = '';
      let protocol = 'tcp';
      let remotePort = 443;

      try {
        configText = Buffer.from(record.OpenVPN_ConfigData_Base64, 'base64').toString('utf-8');
        const protoMatch = configText.match(/^proto\s+(tcp|udp)/m);
        if (protoMatch) protocol = protoMatch[1].toLowerCase();
        const remoteMatch = configText.match(/^remote\s+[\d.]+\s+(\d+)/m);
        if (remoteMatch) remotePort = parseInt(remoteMatch[1]);
      } catch (e) { /* skip */ }

      const hostName = record['#HostName'] || '';
      const isPublicVpn = hostName.startsWith('public-vpn');

      return {
        id: record.IP,
        country: record.CountryLong,
        city: record.CountryLong,
        countryCode: record.CountryShort,
        flagEmoji: getFlagEmoji(record.CountryShort),
        ipAddress: record.IP,
        load: (() => {
          const sessions = parseInt(record.NumVpnSessions) || 0;
          const speed = parseInt(record.Speed) || 1;
          const speedMbps = speed / 1000000;
          const ratio = sessions / Math.max(speedMbps / 5, 1);
          return Math.min(95, Math.max(5, Math.floor(ratio * 10)));
        })(),
        pingMs: parseInt(record.Ping) || 0,
        speed: parseInt(record.Speed) || 0,
        uptime: parseInt(record.Uptime) || 0,
        reliability: calculateReliabilityScore(record),
        isPremium: false,
        isPublicVpn,
        openVpnConfigBase64: record.OpenVPN_ConfigData_Base64,
        protocol,
        remotePort
      };
    })
    .filter(s => {
      // ── BLOCK LIST ──
      const blocked = ['Russian Federation', 'Viet Nam', 'Romania'];
      if (blocked.includes(s.country)) return false;

      if (s.protocol !== 'tcp') return false;
      if (s.pingMs <= 0 || s.speed <= 0) return false;
      if (s.isPublicVpn) return true;
      if (s.speed < 1000000) return false;    // Min 1 Mbps
      if (s.uptime < 60000) return false;      // Min 1 min
      if (s.pingMs > 800) return false;        // Max 800ms
      return true;
    });

  // ── 1. Group by Country ──
  const grouped = {};
  for (const s of parsedServers) {
    if (!grouped[s.country]) grouped[s.country] = [];
    grouped[s.country].push(s);
  }

  // ── 2. Sort each country's group by RELIABILITY SCORE (highest first) ──
  for (const c in grouped) {
    grouped[c].sort((a, b) => {
      // Public VPN servers always on top
      if (a.isPublicVpn && !b.isPublicVpn) return -1;
      if (!a.isPublicVpn && b.isPublicVpn) return 1;
      // Then by reliability score (descending)
      return b.reliability - a.reliability;
    });
  }

  // ── 3. Interleave (Round-Robin) for maximum diversity ──
  const finalServers = [];
  const countries = Object.keys(grouped).sort();
  let maxLen = 0;
  for (const c of countries) if (grouped[c].length > maxLen) maxLen = grouped[c].length;

  for (let i = 0; i < maxLen; i++) {
    for (const c of countries) {
      if (grouped[c][i]) {
        finalServers.push(grouped[c][i]);
      }
    }
  }

  return finalServers.slice(0, 250);
};

const getLoadBalancedServers = (servers) => {
  if (!servers || servers.length < 10) return servers;
  
  // Create a copy to avoid mutating the cached array
  const list = [...servers];
  
  // Extract top 10 servers by reliability
  const top10 = list.slice(0, 10);
  const rest = list.slice(10);
  
  // Light shuffle for top 10 to distribute load (but keep reliability bias)
  for (let i = top10.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [top10[i], top10[j]] = [top10[j], top10[i]];
  }
  
  return [...top10, ...rest];
};

// ── Exported: Fetch and cache servers (called on startup + interval) ──
const fetchAndCacheServers = async () => {
  try {
    console.log("[Cache] Fetching fresh data from VPNGate...");
    const response = await axios.get('https://www.vpngate.net/api/iphone/', axiosConfig);
    let csvData = response.data;
    
    // Also update CSV cache
    cachedCsv = csvData;
    lastCsvFetch = Date.now();
    
    csvData = csvData.split('\n').filter(line => !line.startsWith('*')).join('\n');
    const records = parse(csvData, { columns: true, skip_empty_lines: true });
    const parsedServers = processServers(records);
    
    if (parsedServers.length > 0) {
      cachedServers = parsedServers;
      lastFetch = Date.now();
      console.log(`[Cache] ✅ Cached ${parsedServers.length} servers (top reliability: ${parsedServers[0]?.reliability || 0})`);
    } else {
      console.warn("[Cache] ⚠️ No servers parsed, keeping old cache");
    }
  } catch (err) {
    console.error("[Cache] ❌ Fetch failed:", err.message);
  }
};
exports.fetchAndCacheServers = fetchAndCacheServers;

// ── Helper: Compare Semantic Versions ──
// Returns 1 if v1 > v2, -1 if v1 < v2, 0 if v1 == v2
const compareVersions = (v1, v2) => {
  const parts1 = (v1 || '0.0.0').split('.').map(Number);
  const parts2 = (v2 || '0.0.0').split('.').map(Number);
  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const n1 = parts1[i] || 0;
    const n2 = parts2[i] || 0;
    if (n1 > n2) return 1;
    if (n1 < n2) return -1;
  }
  return 0;
};

exports.getServers = async (req, res) => {
  try {
    const clientVersion = req.query.version || '0.0.0';
    const minRequiredVersion = process.env.MIN_APP_VERSION || '1.0.0';
    
    // Check if the client version is lower than the minimum required version
    if (compareVersions(clientVersion, minRequiredVersion) === -1) {
      return res.status(200).json({
        success: false,
        updateRequired: true,
        message: "A new version of Arion VPN is available. Please update to the latest version to continue using the service."
      });
    }

    if (Date.now() - lastFetch < CACHE_TTL && cachedServers.length > 0) {
      const balanced = getLoadBalancedServers(cachedServers);
      return res.status(200).json({ success: true, count: balanced.length, data: balanced });
    }

    // Cache is stale — fetch fresh
    await fetchAndCacheServers();

    const balanced = getLoadBalancedServers(cachedServers);
    res.status(200).json({
      success: true,
      count: balanced.length,
      data: balanced
    });

  } catch (error) {
    console.error("Error fetching from VPNGate:", error.message);
    if (cachedServers.length > 0) {
      const balanced = getLoadBalancedServers(cachedServers);
      return res.status(200).json({ success: true, count: balanced.length, data: balanced });
    }
    res.status(200).json({ success: true, count: 0, data: [] });
  }
};

// ── Background refresh every 30 minutes ──
setInterval(fetchAndCacheServers, 30 * 60 * 1000);
