const axios = require('axios');
const { parse } = require('csv-parse/sync');

let cachedServers = [];
let lastFetch = 0;
const CACHE_TTL = 15 * 60 * 1000; // 15 minutes

let cachedCsv = '';
let lastCsvFetch = 0;
const CSV_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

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
    .map(record => ({
      id: record.IP,
      country: record.CountryLong,
      city: record.CountryLong, // VPNGate only provides Country reliably
      countryCode: record.CountryShort,
      flagEmoji: getFlagEmoji(record.CountryShort),
      ipAddress: record.IP,
      load: Math.min(100, Math.floor((parseInt(record.NumVpnSessions) || 0) * 1.5)), 
      pingMs: parseInt(record.Ping) || 0,
      speed: parseInt(record.Speed) || 0,
      isPremium: false,
      openVpnConfigBase64: record.OpenVPN_ConfigData_Base64
    }))
    .filter(s => s.pingMs > 0 && s.speed > 0);

  // 1. Group by country
  const grouped = {};
  for (const s of parsedServers) {
    if (!grouped[s.country]) grouped[s.country] = [];
    grouped[s.country].push(s);
  }

  // 2. Sort inside each country: Reliable (10-60 load) first, then by ping
  for (const country in grouped) {
    grouped[country].sort((a, b) => {
      const aReliable = a.load >= 10 && a.load <= 60;
      const bReliable = b.load >= 10 && b.load <= 60;
      
      if (aReliable && !bReliable) return -1;
      if (!aReliable && bReliable) return 1;
      
      // If both are equally reliable/unreliable, sort by lowest ping
      return a.pingMs - b.pingMs;
    });
  }

  // 3. Sort countries by the ping of their best server
  const countries = Object.keys(grouped).sort((c1, c2) => {
    return grouped[c1][0].pingMs - grouped[c2][0].pingMs;
  });

  // 4. Interleave (Round-Robin) to guarantee country variety at the top
  const finalSortedServers = [];
  let maxLen = 0;
  for (const country of countries) {
    if (grouped[country].length > maxLen) maxLen = grouped[country].length;
  }

  for (let i = 0; i < maxLen; i++) {
    for (const country of countries) {
      if (grouped[country][i]) {
        finalSortedServers.push(grouped[country][i]);
      }
    }
  }

  // Return the top 80 diverse and reliable servers
  return finalSortedServers.slice(0, 80);
};

exports.getServers = async (req, res) => {
  try {
    if (Date.now() - lastFetch < CACHE_TTL && cachedServers.length > 0) {
      return res.status(200).json({ success: true, count: cachedServers.length, data: cachedServers });
    }

    console.log("Fetching fresh data from VPNGate...");
    const response = await axios.get('http://www.vpngate.net/api/iphone/', { timeout: 8000 });
    let csvData = response.data;
    
    // VPNGate CSV starts with "*vpn_servers\n" and ends with "*\n"
    csvData = csvData.split('\n').filter(line => !line.startsWith('*')).join('\n');

    const records = parse(csvData, {
      columns: true,
      skip_empty_lines: true
    });

    const parsedServers = processServers(records);

    if (parsedServers.length > 0) {
      cachedServers = parsedServers;
      lastFetch = Date.now();
    }

    res.status(200).json({
      success: true,
      count: cachedServers.length,
      data: cachedServers
    });

  } catch (error) {
    console.error("Error fetching from VPNGate:", error.message);
    if (cachedServers.length > 0) {
      return res.status(200).json({ success: true, count: cachedServers.length, data: cachedServers });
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
      console.log(`Background Refresh: Success! Cached ${cachedServers.length} servers.`);
    }
  } catch (err) {
    console.error("Background Refresh Failed:", err.message);
  }
}, 5 * 60 * 1000); // Every 5 minutes
