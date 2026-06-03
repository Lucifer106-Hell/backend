process.env.NODE_ENV = 'test';
process.env.ADMOB_SSV_DISABLE_SIGNATURE_VERIFICATION = 'true';
delete process.env.DATABASE_URL;
process.env.CACHE_DIR = require('fs').mkdtempSync(
  require('path').join(require('os').tmpdir(), 'arion-rewards-'),
);

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  claimClientReward,
  createRewardSession,
  getRewardStatus,
  handleAdMobSsv,
} = require('../controllers/rewardController');

const mockResponse = () => {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
};

const installId = 'abcdefghijklmnopqrstuvwxyz123456';

test('reward session plus verified SSV callback grants Time Bank', async () => {
  const sessionRes = mockResponse();
  await createRewardSession(
    {
      body: {
        installId,
        rewardMinutes: 20,
        nonce: 'nonce-test',
      },
      get: () => undefined,
    },
    sessionRes,
  );

  assert.equal(sessionRes.statusCode, 200);
  assert.equal(sessionRes.body.success, true);
  assert.ok(sessionRes.body.customData);

  const customData = encodeURIComponent(sessionRes.body.customData);
  const callbackRes = mockResponse();
  await handleAdMobSsv(
    {
      originalUrl:
        `/api/v1/rewards/admob-ssv?ad_network=5450213213286189855&ad_unit=2025925938` +
        `&custom_data=${customData}&reward_amount=1&reward_item=boost` +
        `&timestamp=${Date.now()}&transaction_id=tx-test-1&user_id=${installId}` +
        '&signature=test-signature&key_id=1',
      query: {
        ad_network: '5450213213286189855',
        ad_unit: '2025925938',
        custom_data: sessionRes.body.customData,
        reward_amount: '1',
        reward_item: 'boost',
        timestamp: String(Date.now()),
        transaction_id: 'tx-test-1',
        user_id: installId,
      },
    },
    callbackRes,
  );

  assert.equal(callbackRes.statusCode, 200);
  assert.equal(callbackRes.body.success, true);
  assert.equal(callbackRes.body.rewarded, true);
  assert.equal(callbackRes.body.rewardMinutes, 20);

  const statusRes = mockResponse();
  await getRewardStatus(
    {
      query: { installId },
      get: () => undefined,
    },
    statusRes,
  );

  assert.equal(statusRes.body.success, true);
  assert.equal(statusRes.body.premiumActive, true);
  assert.ok(statusRes.body.premiumUntil);
  assert.equal(statusRes.body.rewardedAdsUsedToday, 1);
});

test('client earned callback grants Time Bank without waiting for SSV', async () => {
  const clientInstallId = 'clientclaimabcdefghijklmnopqrstuvwxyz';
  const sessionRes = mockResponse();
  await createRewardSession(
    {
      body: {
        installId: clientInstallId,
        rewardMinutes: 15,
        nonce: 'nonce-client-claim',
      },
      get: () => undefined,
    },
    sessionRes,
  );

  const claimRes = mockResponse();
  await claimClientReward(
    {
      body: {
        installId: clientInstallId,
        sessionId: sessionRes.body.sessionId,
      },
      get: () => undefined,
    },
    claimRes,
  );

  assert.equal(claimRes.statusCode, 200);
  assert.equal(claimRes.body.success, true);
  assert.equal(claimRes.body.rewarded, true);
  assert.equal(claimRes.body.rewardMinutes, 15);
  assert.ok(claimRes.body.premiumUntil);

  const duplicateClaimRes = mockResponse();
  await claimClientReward(
    {
      body: {
        installId: clientInstallId,
        sessionId: sessionRes.body.sessionId,
      },
      get: () => undefined,
    },
    duplicateClaimRes,
  );

  assert.equal(duplicateClaimRes.statusCode, 200);
  assert.equal(duplicateClaimRes.body.success, true);
  assert.equal(duplicateClaimRes.body.duplicate, true);

  const statusRes = mockResponse();
  await getRewardStatus(
    {
      query: { installId: clientInstallId },
      get: () => undefined,
    },
    statusRes,
  );

  assert.equal(statusRes.body.premiumActive, true);
  assert.equal(statusRes.body.rewardedAdsUsedToday, 1);
});

test('production client earned callback grants unless SSV-only mode is forced', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousAllowClientRewardGrant = process.env.ALLOW_CLIENT_REWARD_GRANT;
  process.env.NODE_ENV = 'production';
  delete process.env.ALLOW_CLIENT_REWARD_GRANT;

  try {
    const clientInstallId = 'prodclientgrantabcdefghijklmnopqrstuvwxyz';
    const sessionRes = mockResponse();
    await createRewardSession(
      {
        body: {
          installId: clientInstallId,
          rewardMinutes: 15,
          nonce: 'nonce-prod-client-claim',
        },
        get: () => undefined,
      },
      sessionRes,
    );

    const claimRes = mockResponse();
    await claimClientReward(
      {
        body: {
          installId: clientInstallId,
          sessionId: sessionRes.body.sessionId,
        },
        get: () => undefined,
      },
      claimRes,
    );

    assert.equal(claimRes.statusCode, 200);
    assert.equal(claimRes.body.success, true);
    assert.equal(claimRes.body.rewarded, true);
    assert.equal(claimRes.body.rewardMinutes, 15);
    assert.ok(claimRes.body.premiumUntil);
  } finally {
    process.env.NODE_ENV = previousNodeEnv;
    if (previousAllowClientRewardGrant === undefined) {
      delete process.env.ALLOW_CLIENT_REWARD_GRANT;
    } else {
      process.env.ALLOW_CLIENT_REWARD_GRANT = previousAllowClientRewardGrant;
    }
  }
});

test('client callback waits for SSV when production fallback is disabled', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousAllowClientRewardGrant = process.env.ALLOW_CLIENT_REWARD_GRANT;
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_CLIENT_REWARD_GRANT = 'false';

  try {
    const clientInstallId = 'ssvonlyabcdefghijklmnopqrstuvwxyz123';
    const sessionRes = mockResponse();
    await createRewardSession(
      {
        body: {
          installId: clientInstallId,
          rewardMinutes: 15,
          nonce: 'nonce-ssv-only',
        },
        get: () => undefined,
      },
      sessionRes,
    );

    const claimRes = mockResponse();
    await claimClientReward(
      {
        body: {
          installId: clientInstallId,
          sessionId: sessionRes.body.sessionId,
        },
        get: () => undefined,
      },
      claimRes,
    );

    assert.equal(claimRes.statusCode, 200);
    assert.equal(claimRes.body.success, true);
    assert.equal(claimRes.body.rewarded, false);
    assert.equal(claimRes.body.reason, 'waiting_for_ssv');

    const statusRes = mockResponse();
    await getRewardStatus(
      {
        query: { installId: clientInstallId },
        get: () => undefined,
      },
      statusRes,
    );

    assert.equal(statusRes.body.premiumActive, false);
    assert.equal(statusRes.body.rewardedAdsUsedToday, 0);
  } finally {
    process.env.NODE_ENV = previousNodeEnv;
    if (previousAllowClientRewardGrant === undefined) {
      delete process.env.ALLOW_CLIENT_REWARD_GRANT;
    } else {
      process.env.ALLOW_CLIENT_REWARD_GRANT = previousAllowClientRewardGrant;
    }
  }
});

test('AdMob setup probe is accepted without granting reward', async () => {
  const callbackRes = mockResponse();
  await handleAdMobSsv(
    {
      originalUrl:
        '/api/v1/rewards/admob-ssv?user_id=91e5582a-ab19-485a-9194-5e844fbb15f7',
      query: {
        user_id: '91e5582a-ab19-485a-9194-5e844fbb15f7',
      },
    },
    callbackRes,
  );

  assert.equal(callbackRes.statusCode, 200);
  assert.equal(callbackRes.body.success, true);
  assert.equal(callbackRes.body.rewarded, false);
  assert.equal(callbackRes.body.reason, 'ssv_setup_probe');
});

test('signed setup callback without app reward session does not grant reward', async () => {
  const callbackRes = mockResponse();
  await handleAdMobSsv(
    {
      originalUrl:
        '/api/v1/rewards/admob-ssv?ad_network=5450213213286189855&ad_unit=2025925938' +
        '&reward_amount=1&reward_item=boost' +
        `&timestamp=${Date.now()}&transaction_id=tx-setup-1&user_id=${installId}` +
        '&signature=test-signature&key_id=1',
      query: {
        ad_network: '5450213213286189855',
        ad_unit: '2025925938',
        reward_amount: '1',
        reward_item: 'boost',
        timestamp: String(Date.now()),
        transaction_id: 'tx-setup-1',
        user_id: installId,
        signature: 'test-signature',
        key_id: '1',
      },
    },
    callbackRes,
  );

  assert.equal(callbackRes.statusCode, 200);
  assert.equal(callbackRes.body.success, true);
  assert.equal(callbackRes.body.rewarded, false);
  assert.equal(callbackRes.body.reason, 'missing_reward_session');
});

test('signed callback with unknown app reward session does not grant reward', async () => {
  const missingSessionData = Buffer.from(
    JSON.stringify({ v: 1, sid: 'missing-session-id' }),
    'utf-8',
  ).toString('base64url');
  const callbackRes = mockResponse();
  await handleAdMobSsv(
    {
      originalUrl:
        '/api/v1/rewards/admob-ssv?ad_network=5450213213286189855&ad_unit=2025925938' +
        `&custom_data=${missingSessionData}&reward_amount=1&reward_item=boost` +
        `&timestamp=${Date.now()}&transaction_id=tx-setup-2&user_id=${installId}` +
        '&signature=test-signature&key_id=1',
      query: {
        ad_network: '5450213213286189855',
        ad_unit: '2025925938',
        custom_data: missingSessionData,
        reward_amount: '1',
        reward_item: 'boost',
        timestamp: String(Date.now()),
        transaction_id: 'tx-setup-2',
        user_id: installId,
        signature: 'test-signature',
        key_id: '1',
      },
    },
    callbackRes,
  );

  assert.equal(callbackRes.statusCode, 200);
  assert.equal(callbackRes.body.success, true);
  assert.equal(callbackRes.body.rewarded, false);
  assert.equal(callbackRes.body.reason, 'reward_session_not_found');
});
