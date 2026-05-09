const express = require('express');
const { getServers, getRawServers } = require('../controllers/serverController');

const router = express.Router();

router.route('/').get(getServers);
router.route('/raw').get(getRawServers);

module.exports = router;
