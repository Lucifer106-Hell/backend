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

    const parsedServers = records
      .filter(record => record.OpenVPN_ConfigData_Base64) 
      .map(record => {
        return {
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
        };
      })
      .filter(s => s.pingMs > 0 && s.speed > 0) // filter out invalid ping/speed
      .sort((a, b) => a.pingMs - b.pingMs) // lowest ping first
      .slice(0, 50); // Send top 50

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
    // If VPNGate fails, try to return cache or fallback dummy
    if (cachedServers.length > 0) {
      return res.status(200).json({ success: true, count: cachedServers.length, data: cachedServers });
    }
    
    // Fallback dummy servers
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
    
    // Cache the raw CSV
    cachedCsv = csvData;
    lastCsvFetch = Date.now();

    // Cache the parsed JSON
    csvData = csvData.split('\n').filter(line => !line.startsWith('*')).join('\n');
    const records = parse(csvData, { columns: true, skip_empty_lines: true });

    const parsedServers = records
      .filter(record => record.OpenVPN_ConfigData_Base64) 
      .map(record => ({
        id: record.IP,
        country: record.CountryLong,
        city: record.CountryLong,
        countryCode: record.CountryShort,
        flagEmoji: String.fromCodePoint(...(record.CountryShort.toUpperCase().split('').map(char => 127397 + char.charCodeAt()))),
        ipAddress: record.IP,
        load: Math.min(100, Math.floor((parseInt(record.NumVpnSessions) || 0) * 1.5)), 
        pingMs: parseInt(record.Ping) || 0,
        speed: parseInt(record.Speed) || 0,
        isPremium: false,
        openVpnConfigBase64: record.OpenVPN_ConfigData_Base64
      }))
      .filter(s => s.pingMs > 0 && s.speed > 0)
      .sort((a, b) => a.pingMs - b.pingMs)
      .slice(0, 80);

    if (parsedServers.length > 0) {
      cachedServers = parsedServers;
      lastFetch = Date.now();
      console.log(`Background Refresh: Success! Cached ${cachedServers.length} servers.`);
    }
  } catch (err) {
    console.error("Background Refresh Failed:", err.message);
  }
}, 5 * 60 * 1000); // Every 5 minutes
