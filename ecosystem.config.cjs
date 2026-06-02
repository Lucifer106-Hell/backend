module.exports = {
  apps: [
    {
      name: 'arion-vpn-api',
      script: 'index.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: process.env.PORT || 5000,
        CACHE_DIR: process.env.CACHE_DIR || '.cache',
      },
    },
  ],
};
