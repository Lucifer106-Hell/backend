const express = require('express');
const {
  createRewardSession,
  getRewardStatus,
  handleAdMobSsv,
} = require('../controllers/rewardController');

const router = express.Router();

router.route('/session').post(createRewardSession);
router.route('/status').get(getRewardStatus);
router.route('/admob-ssv').get(handleAdMobSsv);

module.exports = router;
