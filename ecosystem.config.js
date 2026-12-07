// pm2 config: restarts the dashboard cleanly if it ever grows too large, before Linux kills it.
//   pm2 start ecosystem.config.js   (first time)   |   pm2 reload ecosystem.config.js   (later)
//   pm2 save
module.exports = {
  apps: [{
    name: 'meltrovia-dashboard',
    script: 'src/index.js',
    max_memory_restart: '2G',
    restart_delay: 3000,
    exp_backoff_restart_delay: 200,
  }],
};
