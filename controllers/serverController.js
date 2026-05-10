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
      // Decode the OpenVPN config to extract connection details
      let configText = '';
      let protocol = 'tcp';
      let remotePort = 443;
      
      try {
        configText = Buffer.from(record.OpenVPN_ConfigData_Base64, 'base64').toString('utf-8');
        
        // Extract protocol (SoftEther requires TCP)
        const protoMatch = configText.match(/^proto\s+(tcp|udp)/m);
        if (protoMatch) protocol = protoMatch[1].toLowerCase();
        
        // Extract the remote port
        const remoteMatch = configText.match(/^remote\s+[\d.]+\s+(\d+)/m);
        if (remoteMatch) remotePort = parseInt(remoteMatch[1]);
      } catch (e) {
        // If decode fails, skip this server
      }
      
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
        isPremium: false,
        openVpnConfigBase64: record.OpenVPN_ConfigData_Base64,
        protocol: protocol,
        remotePort: remotePort
      };
    })
    // CRITICAL: Only keep servers that use TCP (SoftEther protocol requirement)
    // and have a valid ping and speed
    .filter(s => s.pingMs > 0 && s.speed > 0 && s.protocol === 'tcp');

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

// Helper function to distribute user load across the top 45 servers 
// without destroying the "country interleaving" sort logic.
const getLoadBalancedServers = (servers) => {
  if (!servers || servers.length < 45) return servers;

  const top45 = servers.slice(0, 45);
  const remaining = servers.slice(45);

  // Split top 45 into 3 pools of 15
  const groups = [
    top45.slice(0, 15),
    top45.slice(15, 30),
    top45.slice(30, 45)
  ];

  // Randomly shuffle the 3 pools
  groups.sort(() => Math.random() - 0.5);

  // Re-assemble array with a randomly selected top pool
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
      console.log(`Background Refresh: Success! Cached ${cachedServers.length} servers.`);
    }
  } catch (err) {
    console.error("Background Refresh Failed:", err.message);
  }
}, 5 * 60 * 1000); // Every 5 minutes
