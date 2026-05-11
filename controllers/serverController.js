const axios = require('axios');
const { parse } = require('csv-parse/sync');

let cachedServers = [];
let lastFetch = 0;
const CACHE_TTL = 3 * 60 * 1000; // 3 minutes

let cachedCsv = '';
let lastCsvFetch = 0;
const CSV_CACHE_TTL = 3 * 60 * 1000; // 3 minutes

exports.getRawServers = async (req, res) => {
  try {
    if (Date.now() - lastCsvFetch < CSV_CACHE_TTL && cachedCsv.length > 0) {
      res.setHeader('Content-Type', 'text/plain');
      return res.send(cachedCsv);
    }

    console.log("Fetching fresh CSV data from VPNGate...");
    const response = await axios.get('http://www.vpngate.net/api/iphone/', { timeout: 15000 });
    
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
        isPremium: false,
        isPublicVpn,
        openVpnConfigBase64: record.OpenVPN_ConfigData_Base64,
        protocol,
        remotePort
      };
    })
    .filter(s => {
      // ── BLOCK LIST ──
      const blocked = ['Russian Federation', 'Viet Nam'];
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

  // ── 2. Sort each country's group (official first, then speed) ──
  for (const c in grouped) {
    grouped[c].sort((a, b) => {
      if (a.isPublicVpn && !b.isPublicVpn) return -1;
      if (!a.isPublicVpn && b.isPublicVpn) return 1;
      return b.speed - a.speed;
    });
  }

  // ── 3. Interleave (Round-Robin) for maximum diversity ──
  const finalServers = [];
  const countries = Object.keys(grouped).sort(); // Sort countries alphabetically for consistency
  let maxLen = 0;
  for (const c of countries) if (grouped[c].length > maxLen) maxLen = grouped[c].length;

  for (let i = 0; i < maxLen; i++) {
    for (const c of countries) {
      if (grouped[c][i]) {
        finalServers.push(grouped[c][i]);
      }
    }
  }

  return finalServers.slice(0, 250); // Increased to 250 for even more variety
};

const getLoadBalancedServers = (servers) => {
  if (!servers || servers.length < 10) return servers;
  
  // Create a copy to avoid mutating the cached array
  const list = [...servers];
  
  // Extract top 10 servers
  const top10 = list.slice(0, 10);
  const rest = list.slice(10);
  
  // Fisher-Yates shuffle for top 10 to distribute load
  for (let i = top10.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [top10[i], top10[j]] = [top10[j], top10[i]];
  }
  
  return [...top10, ...rest];
};

exports.getServers = async (req, res) => {
  try {
    if (Date.now() - lastFetch < CACHE_TTL && cachedServers.length > 0) {
      const balanced = getLoadBalancedServers(cachedServers);
      return res.status(200).json({ success: true, count: balanced.length, data: balanced });
    }

    console.log("Fetching fresh data from VPNGate...");
    const response = await axios.get('http://www.vpngate.net/api/iphone/', { timeout: 8000 });
    let csvData = response.data;
    csvData = csvData.split('\n').filter(line => !line.startsWith('*')).join('\n');

    const records = parse(csvData, { columns: true, skip_empty_lines: true });
    const parsedServers = processServers(records);

    if (parsedServers.length > 0) {
      cachedServers = parsedServers;
      lastFetch = Date.now();
    }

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

setInterval(async () => {
  try {
    const response = await axios.get('http://www.vpngate.net/api/iphone/', { timeout: 15000 });
    let csvData = response.data;
    cachedCsv = csvData;
    lastCsvFetch = Date.now();
    csvData = csvData.split('\n').filter(line => !line.startsWith('*')).join('\n');
    const records = parse(csvData, { columns: true, skip_empty_lines: true });
    const parsedServers = processServers(records);
    if (parsedServers.length > 0) {
      cachedServers = parsedServers;
      lastFetch = Date.now();
    }
  } catch (err) {}
}, 5 * 60 * 1000);
