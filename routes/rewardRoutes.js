const express = require('express');
const {
  claimClientReward,
  createRewardSession,
  getRewardStatus,
  handleAdMobSsv,
} = require('../controllers/rewardController');

const router = express.Router();

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('CDN-Cache-Control', 'no-store');
  res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
  next();
});

router.route('/session').post(createRewardSession);
router.route('/client-complete').post(claimClientReward);
router.route('/status').get(getRewardStatus);
router.route('/admob-ssv').get(handleAdMobSsv);

module.exports = router;
