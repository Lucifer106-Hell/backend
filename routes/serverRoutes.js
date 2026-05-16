const express = require('express');
const { getServers } = require('../controllers/serverController');

const router = express.Router();

router.route('/').get(getServers);

module.exports = router;
