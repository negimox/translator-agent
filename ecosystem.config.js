/**
 * pm2 process file for the production VM.
 *
 *   npm ci && npm run build          # build at deploy time, not on every start
 *   pm2 delete translator-agent      # once, to replace the old "bash -c npm run start" entry
 *   pm2 start ecosystem.config.js && pm2 save
 *
 * Why these settings (incident of 2026-11-14/18): pm2 had been started from an
 * fnm "multishell" PATH that disappeared, every restart failed instantly, and
 * pm2 restarted it 2,051,396 times until the log filled the disk.
 */
const NODE_BIN = "/home/padmin/.local/share/fnm/node-versions/v22.22.0/installation/bin";

module.exports = {
  apps: [
    {
      name: "translator-agent",
      cwd: __dirname,
      script: "dist/orchestrator-main.js",
      // Absolute interpreter: never depend on the PATH of the shell that ran pm2.
      interpreter: `${NODE_BIN}/node`,
      env: {
        NODE_ENV: "production",
        PATH: `${NODE_BIN}:/usr/local/bin:/usr/bin:/bin`,
      },
      // Give the orchestrator time to stop its agents (each leaves the meeting
      // and closes Chrome) before pm2 sends SIGKILL. pm2's default is 1.6 s.
      kill_timeout: 35000, // > SHUTDOWN_TIMEOUT_MS (30 s) used by orchestrator-main
      // Back off instead of restarting instantly, and stop after repeated
      // crashes shortly after start instead of looping forever.
      exp_backoff_restart_delay: 1000,
      min_uptime: "30s",
      max_restarts: 10,
      // The orchestrator itself uses ~30 MB; this only catches a leak in it.
      max_memory_restart: "400M",
      time: true,
      merge_logs: true,
    },
  ],
};
