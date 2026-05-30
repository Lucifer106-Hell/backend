const express = require('express');
const {
  getServers,
  getRawServers,
  reportServerFailure,
} = require('../controllers/serverController');

const router = express.Router();

router.route('/').get(getServers);
router.route('/raw').get(getRawServers);
router.route('/report-failure').post(reportServerFailure);

module.exports = router;
