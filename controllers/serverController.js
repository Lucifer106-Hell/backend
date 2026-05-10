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
        load: Math.min(100, Math.floor((parseInt(record.NumVpnSessions) || 0) * 1.5)),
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
    // ── STRICT RELIABILITY FILTERS ──
    .filter(s => {
      if (s.protocol !== 'tcp') return false;
      if (s.pingMs <= 0 || s.speed <= 0) return false;
      // Official public-vpn servers always pass (99.9% uptime)
      if (s.isPublicVpn) return true;
      // Volunteer servers must meet quality thresholds:
      if (s.speed < 10000000) return false;   // Min 10 Mbps
      if (s.uptime < 1800000) return false;    // Min 30 min uptime (in ms)
      if (s.pingMs > 150) return false;        // Max 150ms latency
      return true;
    });

  // ── Split into tiers ──
  const publicServers = parsedServers.filter(s => s.isPublicVpn)
    .sort((a, b) => a.pingMs - b.pingMs);

  const volunteerServers = parsedServers.filter(s => !s.isPublicVpn)
    .sort((a, b) => {
      const aOk = a.load >= 5 && a.load <= 60;
      const bOk = b.load >= 5 && b.load <= 60;
      if (aOk && !bOk) return -1;
      if (!aOk && bOk) return 1;
      return a.pingMs - b.pingMs;
    });

  // Limit volunteer servers to max 3 per country for diversity
  const countryCount = {};
  const diverse = volunteerServers.filter(s => {
    countryCount[s.country] = (countryCount[s.country] || 0) + 1;
    return countryCount[s.country] <= 3;
  });

  // Official servers first (most reliable), then quality volunteers
  return [...publicServers, ...diverse].slice(0, 60);
};

// Helper function to distribute user load across servers
const getLoadBalancedServers = (servers) => {
  if (!servers || servers.length < 45) return servers;

  const top45 = servers.slice(0, 45);
  const remaining = servers.slice(45);

  const groups = [
    top45.slice(0, 15),
    top45.slice(15, 30),
    top45.slice(30, 45)
  ];

  groups.sort(() => Math.random() - 0.5);
  return [...groups[0], ...groups[1], ...groups[2], ...remaining];
};

exports.getServers = async (req, res) => {
  try {
    if (Date.now() - lastFetch < CACHE_TTL && cachedServers.length > 0) {
      const balancedServers = getLoadBalancedServers(cachedServers);
      return res.status(200).json({ success: true, count: balancedServers.length, data: balancedServers });
    }

    console.log("Fetching fresh data from VPNGate...");
    const response = await axios.get('http://www.vpngate.net/api/iphone/', { timeout: 8000 });
    let csvData = response.data;
    
    csvData = csvData.split('\n').filter(line => !line.startsWith('*')).join('\n');

    const records = parse(csvData, {
      columns: true,
      skip_empty_lines: true
    });

    const parsedServers = processServers(records);

    if (parsedServers.length > 0) {
      cachedServers = parsedServers;
      lastFetch = Date.now();
      console.log(`Cached ${cachedServers.length} reliable servers (${cachedServers.filter(s => s.isPublicVpn).length} official)`);
    }

    const balancedServers = getLoadBalancedServers(cachedServers);
    res.status(200).json({
      success: true,
      count: balancedServers.length,
      data: balancedServers
    });

  } catch (error) {
    console.error("Error fetching from VPNGate:", error.message);
    if (cachedServers.length > 0) {
      const balancedServers = getLoadBalancedServers(cachedServers);
      return res.status(200).json({ success: true, count: balancedServers.length, data: balancedServers });
    }
    
    const dummy = [
      { id: '1', country: 'Japan', city: 'Tokyo', countryCode: 'JP', flagEmoji: '🇯🇵', ipAddress: '1.2.3.4', load: 45, pingMs: 18, isPremium: false, openVpnConfigBase64: '' }
    ];
    
    res.status(200).json({ success: true, count: dummy.length, data: dummy });
  }
};

// Background refresh timer to keep cache hot
setInterval(async () => {
  try {
    console.log("Background Refresh: Fetching fresh servers from VPNGate...");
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
      console.log(`Background Refresh: ${cachedServers.length} servers (${cachedServers.filter(s => s.isPublicVpn).length} official)`);
    }
  } catch (err) {
    console.error("Background Refresh Failed:", err.message);
  }
}, 5 * 60 * 1000); // Every 5 minutes
