const { resolve } = require('node:path');

const cwd = resolve(__dirname, '..');
module.exports = {
  apps: ['worker', 'api'].map(service => ({
    name: 'technical-scanner-' + service,
    cwd,
    script: 'technical-scanner/' + service + '.mjs',
    instances: 1,
    exec_mode: 'fork',
    watch: false,
    time: true,
    min_uptime: '10s',
    max_restarts: 10,
    exp_backoff_restart_delay: 2000,
    env: { NODE_ENV: 'production', SCANNER_ENV_FILE: resolve(__dirname, '.env') },
  })),
};
