const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const axios = require('axios');
const { GoogleAuth } = require('google-auth-library');
const { Pool } = require('pg');

const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, '..', '.cache');
const REWARD_STORE_FILE = path.join(CACHE_DIR, 'rewards.json');
const ADMOB_KEYS_URL = 'https://www.gstatic.com/admob/reward/verifier-keys.json';

const SESSION_TTL_MS = Number(process.env.REWARD_SESSION_TTL_MS || 15 * 60 * 1000);
const MAX_REWARDED_ADS_PER_DAY = Number(process.env.MAX_REWARDED_ADS_PER_DAY || 8);
const DEFAULT_REWARD_MINUTES = Number(process.env.DEFAULT_REWARD_MINUTES || 15);
const DEFAULT_ADMOB_REWARDED_AD_UNIT_ID =
  'ca-app-pub-9675623947509274/2025925938';
const MIN_REWARD_MINUTES = 15;
const MAX_REWARD_MINUTES = 30;
const KEY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let rewardStore = null;
let admobKeyCache = { fetchedAt: 0, keys: new Map() };
let googleAuthClientPromise = null;
let pgPool = null;
let pgSchemaReady = false;

const emptyStore = () => ({
  users: {},
  sessions: {},
  transactions: {},
});

const usePostgresRewardStore = () => {
  return Boolean(process.env.DATABASE_URL);
};

const getPgPool = () => {
  if (pgPool) return pgPool;
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not configured');
  }

  const ssl =
    process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false };
  pgPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl,
    max: Number(process.env.DATABASE_POOL_MAX || 5),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 8_000,
  });
  return pgPool;
};

const ensurePostgresSchema = async () => {
  if (!usePostgresRewardStore() || pgSchemaReady) return;
  const pool = getPgPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS arion_reward_users (
      install_id TEXT PRIMARY KEY,
      premium_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS arion_reward_sessions (
      session_id TEXT PRIMARY KEY,
      install_id TEXT NOT NULL REFERENCES arion_reward_users(install_id) ON DELETE CASCADE,
      reward_minutes INTEGER NOT NULL,
      nonce TEXT,
      integrity JSONB NOT NULL DEFAULT '{}'::jsonb,
      client_granted BOOLEAN NOT NULL DEFAULT FALSE,
      client_granted_at TIMESTAMPTZ,
      client_transaction_id TEXT,
      ssv_verified_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_arion_reward_sessions_install_id
      ON arion_reward_sessions(install_id);
    CREATE INDEX IF NOT EXISTS idx_arion_reward_sessions_expires_at
      ON arion_reward_sessions(expires_at);

    CREATE TABLE IF NOT EXISTS arion_reward_daily_usage (
      install_id TEXT NOT NULL REFERENCES arion_reward_users(install_id) ON DELETE CASCADE,
      day DATE NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (install_id, day)
    );

    CREATE TABLE IF NOT EXISTS arion_reward_transactions (
      transaction_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      install_id TEXT NOT NULL REFERENCES arion_reward_users(install_id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      reward_minutes INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_arion_reward_transactions_install_id
      ON arion_reward_transactions(install_id);
    CREATE INDEX IF NOT EXISTS idx_arion_reward_transactions_session_id
      ON arion_reward_transactions(session_id);
  `);
  pgSchemaReady = true;
};

const prunePostgresRewardData = async (client) => {
  await client.query(`
    DELETE FROM arion_reward_sessions
    WHERE expires_at <= NOW() AND client_granted = FALSE
  `);
  await client.query(`
    DELETE FROM arion_reward_sessions
    WHERE created_at < NOW() - INTERVAL '30 days'
  `);
  await client.query(`
    DELETE FROM arion_reward_transactions
    WHERE created_at < NOW() - INTERVAL '30 days'
  `);
};

const ensureCacheDir = async () => {
  await fs.mkdir(CACHE_DIR, { recursive: true });
};

const loadRewardStore = async () => {
  if (rewardStore) return rewardStore;
  try {
    const raw = await fs.readFile(REWARD_STORE_FILE, 'utf-8');
    rewardStore = { ...emptyStore(), ...JSON.parse(raw) };
  } catch (_) {
    rewardStore = emptyStore();
  }
  return rewardStore;
};

const saveRewardStore = async () => {
  await ensureCacheDir();
  await fs.writeFile(REWARD_STORE_FILE, JSON.stringify(rewardStore, null, 2));
};

const todayKey = () => new Date().toISOString().slice(0, 10);

const normalizeInstallId = (value) => {
  const installId = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{16,96}$/.test(installId)) return null;
  return installId;
};

const clampRewardMinutes = (value) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_REWARD_MINUTES;
  return Math.max(MIN_REWARD_MINUTES, Math.min(MAX_REWARD_MINUTES, Math.round(parsed)));
};

const randomId = () => crypto.randomBytes(24).toString('base64url');

const toIsoStringOrNull = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString();
};

const getUserRecord = (store, installId) => {
  store.users[installId] = {
    premiumUntil: null,
    dailyRewards: {},
    transactions: {},
    ...(store.users[installId] || {}),
  };
  store.users[installId].dailyRewards ||= {};
  store.users[installId].transactions ||= {};
  return store.users[installId];
};

const pruneExpiredSessions = (store) => {
  const now = Date.now();
  for (const [sessionId, session] of Object.entries(store.sessions || {})) {
    if (Date.parse(session.expiresAt) <= now) {
      delete store.sessions[sessionId];
    }
  }
};

const pruneOldTransactions = (store) => {
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  for (const [transactionId, transaction] of Object.entries(store.transactions || {})) {
    if (Date.parse(transaction.createdAt) < cutoff) {
      delete store.transactions[transactionId];
    }
  }
};

const decodeBase64Url = (value) => {
  let decoded = String(value || '');
  try {
    decoded = decodeURIComponent(decoded);
  } catch (_) {
    // Keep the original value if it is already decoded or malformed.
  }
  const normalized = decoded.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
};

const decodeRewardCustomData = (customData) => {
  if (!customData) return {};
  try {
    return JSON.parse(decodeBase64Url(decodeURIComponent(customData)).toString('utf-8'));
  } catch (_) {
    return {};
  }
};

const encodeRewardCustomData = (payload) => {
  return Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
};

const shouldSkipSsvVerification = () => {
  return (
    process.env.NODE_ENV !== 'production' &&
    process.env.ADMOB_SSV_DISABLE_SIGNATURE_VERIFICATION === 'true'
  );
};

const allowClientRewardGrant = () => {
  if (process.env.ALLOW_CLIENT_REWARD_GRANT === 'false') return false;
  if (process.env.ALLOW_CLIENT_REWARD_GRANT === 'true') return true;
  // Rewarded ads are credited only after the app receives Google's
  // onUserEarnedReward callback. SSV still validates/audits the grant later.
  return true;
};

const getAdMobPublicKeys = async () => {
  if (
    admobKeyCache.keys.size > 0 &&
    Date.now() - admobKeyCache.fetchedAt < KEY_CACHE_TTL_MS
  ) {
    return admobKeyCache.keys;
  }

  const response = await axios.get(ADMOB_KEYS_URL, { timeout: 5000 });
  const keys = new Map();
  for (const key of response.data?.keys || []) {
    keys.set(String(key.keyId), key.pem);
  }
  if (keys.size === 0) throw new Error('No AdMob SSV public keys available');
  admobKeyCache = { fetchedAt: Date.now(), keys };
  return keys;
};

const getSignedSsvContent = (originalUrl) => {
  const queryString = originalUrl.split('?')[1] || '';
  const params = new URLSearchParams(queryString);
  const signature = params.get('signature');
  const keyId = params.get('key_id');
  if (!signature) throw new Error('Missing SSV signature');
  if (!keyId) throw new Error('Missing SSV key_id');

  const signatureMarker = 'signature=';
  const signatureIndex = queryString.indexOf(signatureMarker);
  if (signatureIndex < 1) throw new Error('Missing SSV signature');

  const signedContentEnd =
    queryString[signatureIndex - 1] === '&' ? signatureIndex - 1 : signatureIndex;
  const signedContent = queryString.slice(0, signedContentEnd);
  if (!signedContent) throw new Error('Missing signed SSV content');

  return { signedContent, signature, keyId };
};

const hasSignedSsvFields = (req) => {
  if (req.query?.signature && req.query?.key_id) return true;
  const queryString = req.originalUrl?.split('?')[1] || '';
  if (!queryString) return false;
  const params = new URLSearchParams(queryString);
  return Boolean(params.get('signature') && params.get('key_id'));
};

const getRewardSessionIdFromRequest = (req) => {
  const customData = decodeRewardCustomData(req.query?.custom_data);
  const sessionId = typeof customData.sid === 'string' ? customData.sid : '';
  return sessionId.trim() || null;
};

const normalizeSessionId = (value) => {
  const sessionId = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(sessionId)) return null;
  return sessionId;
};

const verifyAdMobSsvCallback = async (req) => {
  if (shouldSkipSsvVerification()) {
    return { verified: false, skipped: true };
  }

  const { signedContent, signature, keyId } = getSignedSsvContent(req.originalUrl);
  const publicKeys = await getAdMobPublicKeys();
  const pem = publicKeys.get(String(keyId));
  if (!pem) throw new Error('Unknown AdMob SSV key_id');

  const verifier = crypto.createVerify('sha256');
  verifier.update(signedContent, 'utf-8');
  verifier.end();

  const isValid = verifier.verify(pem, decodeBase64Url(signature));
  if (!isValid) throw new Error('Invalid AdMob SSV signature');
  return { verified: true, skipped: false };
};

const expectedAdUnitMatches = (callbackAdUnit) => {
  const expected = process.env.ADMOB_REWARDED_AD_UNIT_ID || DEFAULT_ADMOB_REWARDED_AD_UNIT_ID;
  if (!expected || !callbackAdUnit) return true;
  const expectedLeaf = expected.split('/').pop();
  return callbackAdUnit === expected || callbackAdUnit === expectedLeaf;
};

const getGoogleAuthClient = async () => {
  if (googleAuthClientPromise) return googleAuthClientPromise;
  const scopes = ['https://www.googleapis.com/auth/playintegrity'];
  let authOptions = { scopes };

  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    authOptions = {
      credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON),
      scopes,
    };
  }

  googleAuthClientPromise = new GoogleAuth(authOptions).getClient();
  return googleAuthClientPromise;
};

const decodePlayIntegrityToken = async (integrityToken) => {
  const packageName = process.env.PLAY_INTEGRITY_PACKAGE_NAME || 'com.arionvpn.app';
  const client = await getGoogleAuthClient();
  const response = await client.request({
    url: `https://playintegrity.googleapis.com/v1/${packageName}:decodeIntegrityToken`,
    method: 'POST',
    data: { integrity_token: integrityToken },
  });
  return response.data?.tokenPayloadExternal || {};
};

const verifyPlayIntegrityIfConfigured = async ({ integrityToken, nonce }) => {
  const enforce = process.env.PLAY_INTEGRITY_ENFORCE === 'true';
  if (!integrityToken) {
    if (enforce) throw new Error('Missing Play Integrity token');
    return { checked: false, accepted: true, reason: 'missing_token' };
  }

  try {
    const payload = await decodePlayIntegrityToken(integrityToken);
    const requestDetails = payload.requestDetails || {};
    const appIntegrity = payload.appIntegrity || {};
    const deviceIntegrity = payload.deviceIntegrity || {};
    const deviceVerdicts = deviceIntegrity.deviceRecognitionVerdict || [];
    const packageName = process.env.PLAY_INTEGRITY_PACKAGE_NAME || 'com.arionvpn.app';
    const requiredAppVerdict =
      process.env.PLAY_INTEGRITY_REQUIRED_APP_VERDICT || 'PLAY_RECOGNIZED';
    const requiredDeviceVerdicts = (
      process.env.PLAY_INTEGRITY_REQUIRED_DEVICE_VERDICTS || 'MEETS_DEVICE_INTEGRITY'
    )
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);

    const packageOk =
      !packageName || requestDetails.requestPackageName === packageName;
    const nonceOk = !nonce || requestDetails.nonce === nonce;
    const appOk =
      !requiredAppVerdict ||
      appIntegrity.appRecognitionVerdict === requiredAppVerdict;
    const deviceOk = requiredDeviceVerdicts.every((verdict) =>
      deviceVerdicts.includes(verdict),
    );

    if (!packageOk || !nonceOk || !appOk || !deviceOk) {
      throw new Error('Play Integrity verdict rejected');
    }

    return {
      checked: true,
      accepted: true,
      appRecognitionVerdict: appIntegrity.appRecognitionVerdict,
      deviceRecognitionVerdict: deviceVerdicts,
    };
  } catch (error) {
    if (enforce) throw error;
    return {
      checked: false,
      accepted: true,
      reason: error.message,
    };
  }
};

const createRewardSession = async (req, res) => {
  try {
    const installId = normalizeInstallId(req.body?.installId || req.get('X-Install-ID'));
    if (!installId) {
      return res.status(400).json({ success: false, error: 'Invalid install id.' });
    }

    const rewardMinutes = clampRewardMinutes(req.body?.rewardMinutes);
    const nonce = req.body?.nonce?.toString();
    const integrity = await verifyPlayIntegrityIfConfigured({
      integrityToken: req.body?.integrityToken,
      nonce,
    });

    const now = Date.now();
    const sessionId = randomId();
    const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();

    if (usePostgresRewardStore()) {
      await createPostgresRewardSession({
        sessionId,
        installId,
        rewardMinutes,
        nonce,
        integrity,
        expiresAt,
      });

      return res.json({
        success: true,
        sessionId,
        userId: installId,
        customData: encodeRewardCustomData({ v: 1, sid: sessionId }),
        expiresAt,
        store: 'postgres',
      });
    }

    const store = await loadRewardStore();
    pruneExpiredSessions(store);
    pruneOldTransactions(store);

    store.sessions[sessionId] = {
      installId,
      rewardMinutes,
      nonce,
      integrity,
      createdAt: new Date(now).toISOString(),
      expiresAt,
    };

    await saveRewardStore();

    return res.json({
      success: true,
      sessionId,
      userId: installId,
      customData: encodeRewardCustomData({ v: 1, sid: sessionId }),
      expiresAt,
    });
  } catch (error) {
    console.error('[Reward] Failed to create reward session:', error.message);
    return res.status(403).json({
      success: false,
      error: 'Reward verification failed.',
    });
  }
};

const getRewardStatus = async (req, res) => {
  const installId = normalizeInstallId(req.query?.installId || req.get('X-Install-ID'));
  if (!installId) {
    return res.status(400).json({ success: false, error: 'Invalid install id.' });
  }

  if (usePostgresRewardStore()) {
    const status = await getPostgresRewardStatus(installId);
    return res.json(status);
  }

  const store = await loadRewardStore();
  const user = getUserRecord(store, installId);
  const premiumUntil = user.premiumUntil || null;
  const premiumActive = premiumUntil ? Date.parse(premiumUntil) > Date.now() : false;
  const usedToday = user.dailyRewards?.[todayKey()] || 0;

  return res.json({
    success: true,
    premiumActive,
    premiumUntil: premiumActive ? premiumUntil : null,
    rewardedAdsUsedToday: usedToday,
    rewardedAdsLeftToday: Math.max(0, MAX_REWARDED_ADS_PER_DAY - usedToday),
    serverTime: new Date().toISOString(),
  });
};

const createPostgresRewardSession = async ({
  sessionId,
  installId,
  rewardMinutes,
  nonce,
  integrity,
  expiresAt,
}) => {
  await ensurePostgresSchema();
  const pool = getPgPool();
  await pool.query(
    `INSERT INTO arion_reward_users (install_id)
     VALUES ($1)
     ON CONFLICT (install_id) DO NOTHING`,
    [installId],
  );
  await pool.query(
    `INSERT INTO arion_reward_sessions (
       session_id,
       install_id,
       reward_minutes,
       nonce,
       integrity,
       expires_at
     )
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [
      sessionId,
      installId,
      rewardMinutes,
      nonce || null,
      JSON.stringify(integrity || {}),
      expiresAt,
    ],
  );
};

const getPostgresRewardStatus = async (installId) => {
  await ensurePostgresSchema();
  const pool = getPgPool();
  const [userResult, usageResult] = await Promise.all([
    pool.query(
      `SELECT premium_until
       FROM arion_reward_users
       WHERE install_id = $1`,
      [installId],
    ),
    pool.query(
      `SELECT "count"
       FROM arion_reward_daily_usage
       WHERE install_id = $1 AND day = $2::date`,
      [installId, todayKey()],
    ),
  ]);

  const premiumUntil = userResult.rows[0]?.premium_until || null;
  const premiumUntilIso = toIsoStringOrNull(premiumUntil);
  const premiumActive = premiumUntilIso
    ? Date.parse(premiumUntilIso) > Date.now()
    : false;
  const usedToday = Number(usageResult.rows[0]?.count || 0);

  return {
    success: true,
    premiumActive,
    premiumUntil: premiumActive ? premiumUntilIso : null,
    rewardedAdsUsedToday: usedToday,
    rewardedAdsLeftToday: Math.max(0, MAX_REWARDED_ADS_PER_DAY - usedToday),
    serverTime: new Date().toISOString(),
    store: 'postgres',
  };
};

const grantRewardForSession = async ({
  store,
  installId,
  sessionId,
  transactionId,
  source,
}) => {
  const now = Date.now();
  const session = store.sessions[sessionId];
  if (!session || session.installId !== installId) {
    return {
      success: true,
      rewarded: false,
      reason: 'reward_session_not_found',
    };
  }

  const user = getUserRecord(store, installId);
  if (session.clientGranted) {
    const day = todayKey();
    const usedToday = user.dailyRewards[day] || 0;
    if (transactionId && !store.transactions[transactionId]) {
      store.transactions[transactionId] = {
        installId,
        sessionId,
        source,
        createdAt: new Date(now).toISOString(),
      };
    }
    if (source === 'ssv') delete store.sessions[sessionId];
    return {
      success: true,
      rewarded: true,
      duplicate: true,
      rewardMinutes: clampRewardMinutes(session.rewardMinutes),
      premiumUntil: user.premiumUntil || null,
      rewardedAdsUsedToday: usedToday,
      rewardedAdsLeftToday: Math.max(0, MAX_REWARDED_ADS_PER_DAY - usedToday),
    };
  }

  if (transactionId && store.transactions[transactionId]) {
    return { success: true, duplicate: true };
  }

  const day = todayKey();
  const usedToday = user.dailyRewards[day] || 0;
  if (usedToday >= MAX_REWARDED_ADS_PER_DAY) {
    delete store.sessions[sessionId];
    return {
      success: true,
      rewarded: false,
      reason: 'daily_cap_reached',
      rewardedAdsUsedToday: usedToday,
      rewardedAdsLeftToday: 0,
    };
  }

  const rewardMinutes = clampRewardMinutes(session.rewardMinutes);
  const currentUntil = user.premiumUntil ? Date.parse(user.premiumUntil) : 0;
  const baseTime = Number.isFinite(currentUntil) && currentUntil > now ? currentUntil : now;
  const premiumUntil = new Date(baseTime + rewardMinutes * 60 * 1000).toISOString();

  user.premiumUntil = premiumUntil;
  user.dailyRewards[day] = usedToday + 1;
  user.transactions[transactionId] = {
    rewardMinutes,
    source,
    createdAt: new Date(now).toISOString(),
  };
  store.transactions[transactionId] = {
    installId,
    sessionId,
    source,
    createdAt: new Date(now).toISOString(),
  };

  if (source === 'client') {
    session.clientGranted = true;
    session.clientGrantedAt = new Date(now).toISOString();
    session.clientTransactionId = transactionId;
  } else {
    delete store.sessions[sessionId];
  }

  return {
    success: true,
    rewarded: true,
    rewardMinutes,
    premiumUntil,
    rewardedAdsUsedToday: usedToday + 1,
    rewardedAdsLeftToday: Math.max(0, MAX_REWARDED_ADS_PER_DAY - (usedToday + 1)),
  };
};

const grantPostgresRewardForSession = async ({
  installId,
  sessionId,
  transactionId,
  source,
}) => {
  await ensurePostgresSchema();
  const client = await getPgPool().connect();
  try {
    await client.query('BEGIN');
    await prunePostgresRewardData(client);

    const sessionResult = await client.query(
      `SELECT *
       FROM arion_reward_sessions
       WHERE session_id = $1
       FOR UPDATE`,
      [sessionId],
    );
    const session = sessionResult.rows[0];
    if (!session || session.install_id !== installId) {
      await client.query('COMMIT');
      return {
        success: true,
        rewarded: false,
        reason: 'reward_session_not_found',
      };
    }

    await client.query(
      `INSERT INTO arion_reward_users (install_id)
       VALUES ($1)
       ON CONFLICT (install_id) DO NOTHING`,
      [installId],
    );

    const userResult = await client.query(
      `SELECT premium_until
       FROM arion_reward_users
       WHERE install_id = $1
       FOR UPDATE`,
      [installId],
    );
    const user = userResult.rows[0] || {};

    const day = todayKey();
    await client.query(
      `INSERT INTO arion_reward_daily_usage (install_id, day, "count")
       VALUES ($1, $2::date, 0)
       ON CONFLICT (install_id, day) DO NOTHING`,
      [installId, day],
    );

    const usageResult = await client.query(
      `SELECT "count"
       FROM arion_reward_daily_usage
       WHERE install_id = $1 AND day = $2::date
       FOR UPDATE`,
      [installId, day],
    );
    const usedToday = Number(usageResult.rows[0]?.count || 0);

    if (session.client_granted || session.ssv_verified_at) {
      if (transactionId) {
        await client.query(
          `INSERT INTO arion_reward_transactions (
             transaction_id,
             session_id,
             install_id,
             source,
             reward_minutes
           )
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (transaction_id) DO NOTHING`,
          [transactionId, sessionId, installId, source, session.reward_minutes],
        );
      }
      if (source === 'ssv') {
        await client.query(
          `UPDATE arion_reward_sessions
           SET ssv_verified_at = COALESCE(ssv_verified_at, NOW())
           WHERE session_id = $1`,
          [sessionId],
        );
      }
      await client.query('COMMIT');
      return {
        success: true,
        rewarded: true,
        duplicate: true,
        rewardMinutes: clampRewardMinutes(session.reward_minutes),
        premiumUntil: toIsoStringOrNull(user.premium_until),
        rewardedAdsUsedToday: usedToday,
        rewardedAdsLeftToday: Math.max(0, MAX_REWARDED_ADS_PER_DAY - usedToday),
      };
    }

    if (transactionId) {
      const transactionResult = await client.query(
        `SELECT transaction_id
         FROM arion_reward_transactions
         WHERE transaction_id = $1`,
        [transactionId],
      );
      if (transactionResult.rowCount > 0) {
        await client.query('COMMIT');
        return { success: true, duplicate: true };
      }
    }

    if (usedToday >= MAX_REWARDED_ADS_PER_DAY) {
      await client.query(
        `DELETE FROM arion_reward_sessions
         WHERE session_id = $1`,
        [sessionId],
      );
      await client.query('COMMIT');
      return {
        success: true,
        rewarded: false,
        reason: 'daily_cap_reached',
        rewardedAdsUsedToday: usedToday,
        rewardedAdsLeftToday: 0,
      };
    }

    const rewardMinutes = clampRewardMinutes(session.reward_minutes);
    const now = Date.now();
    const currentUntil = user.premium_until;
    const currentUntilMs = currentUntil ? Date.parse(currentUntil) : 0;
    const baseTime =
      Number.isFinite(currentUntilMs) && currentUntilMs > now ? currentUntilMs : now;
    const premiumUntil = new Date(baseTime + rewardMinutes * 60 * 1000);

    await client.query(
      `UPDATE arion_reward_users
       SET premium_until = $2, updated_at = NOW()
       WHERE install_id = $1`,
      [installId, premiumUntil],
    );
    await client.query(
      `UPDATE arion_reward_daily_usage
       SET "count" = "count" + 1
       WHERE install_id = $1 AND day = $2::date`,
      [installId, day],
    );

    if (transactionId) {
      await client.query(
        `INSERT INTO arion_reward_transactions (
           transaction_id,
           session_id,
           install_id,
           source,
           reward_minutes
         )
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (transaction_id) DO NOTHING`,
        [transactionId, sessionId, installId, source, rewardMinutes],
      );
    }

    if (source === 'client') {
      await client.query(
        `UPDATE arion_reward_sessions
         SET client_granted = TRUE,
             client_granted_at = NOW(),
             client_transaction_id = $2
         WHERE session_id = $1`,
        [sessionId, transactionId],
      );
    } else {
      await client.query(
        `UPDATE arion_reward_sessions
         SET ssv_verified_at = NOW()
         WHERE session_id = $1`,
        [sessionId],
      );
    }

    await client.query('COMMIT');
    return {
      success: true,
      rewarded: true,
      rewardMinutes,
      premiumUntil: premiumUntil.toISOString(),
      rewardedAdsUsedToday: usedToday + 1,
      rewardedAdsLeftToday: Math.max(
        0,
        MAX_REWARDED_ADS_PER_DAY - (usedToday + 1),
      ),
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

const claimClientReward = async (req, res) => {
  try {
    const installId = normalizeInstallId(req.body?.installId || req.get('X-Install-ID'));
    const sessionId = normalizeSessionId(req.body?.sessionId);
    if (!installId || !sessionId) {
      return res.status(400).json({ success: false, error: 'Invalid reward claim.' });
    }

    if (!allowClientRewardGrant()) {
      return res.json({
        success: true,
        rewarded: false,
        reason: 'waiting_for_ssv',
      });
    }

    if (usePostgresRewardStore()) {
      const result = await grantPostgresRewardForSession({
        installId,
        sessionId,
        transactionId: `client:${sessionId}`,
        source: 'client',
      });
      return res.json(result);
    }

    const store = await loadRewardStore();
    pruneExpiredSessions(store);
    pruneOldTransactions(store);

    const result = await grantRewardForSession({
      store,
      installId,
      sessionId,
      transactionId: `client:${sessionId}`,
      source: 'client',
    });

    await saveRewardStore();
    return res.json(result);
  } catch (error) {
    console.error('[Reward] Failed to claim client reward:', error.message);
    return res.status(403).json({ success: false, error: 'Reward claim failed.' });
  }
};

const handleAdMobSsv = async (req, res) => {
  try {
    // The AdMob console can send setup/verification probes before real signed
    // reward callbacks exist. Accept those probes, but never grant anything.
    if (!hasSignedSsvFields(req)) {
      return res.json({
        success: true,
        rewarded: false,
        reason: 'ssv_setup_probe',
      });
    }

    const sessionId = getRewardSessionIdFromRequest(req);
    if (!sessionId) {
      return res.json({
        success: true,
        rewarded: false,
        reason: 'missing_reward_session',
      });
    }

    await verifyAdMobSsvCallback(req);

    if (!expectedAdUnitMatches(req.query?.ad_unit?.toString())) {
      return res.status(403).json({ success: false, error: 'Unexpected ad unit.' });
    }

    const installId = normalizeInstallId(req.query?.user_id);
    const transactionId = req.query?.transaction_id?.toString();
    if (!installId || !transactionId) {
      return res.json({
        success: true,
        rewarded: false,
        reason: 'missing_reward_identity',
      });
    }

    if (usePostgresRewardStore()) {
      const result = await grantPostgresRewardForSession({
        installId,
        sessionId,
        transactionId,
        source: 'ssv',
      });
      return res.json(result);
    }

    const store = await loadRewardStore();
    pruneExpiredSessions(store);
    pruneOldTransactions(store);

    const result = await grantRewardForSession({
      store,
      installId,
      sessionId,
      transactionId,
      source: 'ssv',
    });

    await saveRewardStore();
    return res.json(result);
  } catch (error) {
    console.error('[Reward] Invalid AdMob SSV callback:', error.message);
    return res.status(403).json({ success: false, error: 'Invalid SSV callback.' });
  }
};

module.exports = {
  claimClientReward,
  createRewardSession,
  getRewardStatus,
  handleAdMobSsv,
  _private: {
    clampRewardMinutes,
    decodeRewardCustomData,
    encodeRewardCustomData,
    expectedAdUnitMatches,
    getSignedSsvContent,
    getRewardSessionIdFromRequest,
    hasSignedSsvFields,
    grantRewardForSession,
    grantPostgresRewardForSession,
    usePostgresRewardStore,
    normalizeSessionId,
    normalizeInstallId,
    verifyAdMobSsvCallback,
    ensurePostgresSchema,
    loadRewardStore,
    allowClientRewardGrant,
  },
};
