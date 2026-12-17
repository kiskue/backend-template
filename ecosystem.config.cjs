/**
 * PM2 processes. Also works with "sudo pm2", which drops environment variables.
 *
 * PM2 remembers the folder a process was first started from. On a server that must be the `current` link,
 * which deploy/release.sh moves to each new build, and not the folder of one release.
 */
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');

const parent = path.dirname(__dirname);
const cwd = path.basename(parent) === 'releases' ? path.join(parent, '..', 'current') : __dirname;
const settings = path.join(__dirname, '.env');
const { APP_NAME, APP_ENV } = {
  APP_NAME: require('./package.json').name,
  APP_ENV: 'local',
  ...(existsSync(settings) ? parseEnv(readFileSync(settings, 'utf8')) : {}),
};
// With the environment, so that dev and staging can share a server without replacing each other.
const name = `${APP_NAME}-${APP_ENV}`;
const common = { cwd, kill_timeout: 30_000, node_args: '--enable-source-maps' };

module.exports = {
  apps: [
    {
      ...common,
      name: `${name}-api`,
      script: 'dist/main-api.js',
      // Two processes, so a new version can start while the old one finishes its requests.
      exec_mode: 'cluster',
      instances: 2,
      wait_ready: true,
      listen_timeout: 30_000,
      max_memory_restart: '700M',
    },
    {
      ...common,
      name: `${name}-worker`,
      script: 'dist/main-worker.js',
      // PM2 stops the old one before it starts the new one. Jobs that arrive in between simply wait.
      exec_mode: 'fork',
      instances: 1,
      max_memory_restart: '700M',
    },
  ],
};
