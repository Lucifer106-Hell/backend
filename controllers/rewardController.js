const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const axios = require('axios');
const { GoogleAuth } = require('google-auth-library');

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

const emptyStore = () => ({
  users: {},
  sessions: {},
  transactions: {},
});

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

    const store = await loadRewardStore();
    pruneExpiredSessions(store);
    pruneOldTransactions(store);

    const now = Date.now();
    const sessionId = randomId();
    const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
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

const claimClientReward = async (req, res) => {
  try {
    const installId = normalizeInstallId(req.body?.installId || req.get('X-Install-ID'));
    const sessionId = normalizeSessionId(req.body?.sessionId);
    if (!installId || !sessionId) {
      return res.status(400).json({ success: false, error: 'Invalid reward claim.' });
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
    normalizeSessionId,
    normalizeInstallId,
    verifyAdMobSsvCallback,
    loadRewardStore,
  },
};
