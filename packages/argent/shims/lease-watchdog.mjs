// Lease watchdog: started detached, in its own process group, for every Argent
// lease. All of a lease's teardown runs in the e2e process, so a SIGKILL or
// crash of that process would leave the cloud machine held, the sim-remote and
// agent-device daemons running and the lease directory behind (or let a pending
// `sim-remote login` take a machine for a dead run). When the owner dies before
// releasing, this does what release() does. A released lease has no directory,
// and then this exits without doing anything. The API key comes in the
// environment, as for every sim-remote call.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const env = process.env;
const dir = env.ARGENT_LEASE_DIR;
const owner = Number(env.ARGENT_LEASE_OWNER);
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

while (existsSync(dir) && alive(owner)) await sleep(1000);
if (existsSync(dir)) {
  let daemon;
  try { daemon = JSON.parse(readFileSync(path.join(dir, 'state', 'daemon.json'), 'utf8')).pid; } catch { /* never started */ }
  // As daemon.ts reap(): the daemon, then its process group (a recorder it left), only if that pid
  // is still the agent-device daemon, and the group only if the daemon leads it.
  const group = typeof daemon === 'number' ? spawnSync('ps', ['-o', 'pgid=,command=', '-p', String(daemon)], { encoding: 'utf8' }).stdout ?? '' : '';
  if (group.includes('agent-device')) {
    const leadsGroup = Number.parseInt(group.trim(), 10) === daemon;
    // The daemon never idles out in a lease; the runner it started exits with it.
    try { process.kill(daemon, 'SIGTERM'); } catch { /* gone */ }
    for (let waited = 0; waited < 5000 && alive(daemon); waited += 200) await sleep(200);
    if (alive(daemon)) try { process.kill(daemon, 'SIGKILL'); } catch { /* gone */ }
    if (leadsGroup && alive(-daemon)) {
      try { process.kill(-daemon, 'SIGINT'); } catch { /* gone */ }
      for (let waited = 0; waited < 5000 && alive(-daemon); waited += 200) await sleep(200);
      if (alive(-daemon)) try { process.kill(-daemon, 'SIGKILL'); } catch { /* gone */ }
    }
  }
  // The runner's xcodebuild shim tears its tunnel down through the session's daemon, and a sim-remote
  // call after `daemon stop` would start another one: wait while the shim or its janitor still runs.
  const shimRunning = () => (existsSync(dir) ? readdirSync(dir) : []).filter((entry) => entry.startsWith('argent-xcodebuild-')).some((entry) => {
    try {
      const state = JSON.parse(readFileSync(path.join(dir, entry, 'state.json'), 'utf8'));
      return [state.pid, state.janitor].some((pid) => typeof pid === 'number' && alive(pid));
    } catch { return false; }
  });
  for (let waited = 0; waited < 10_000 && shimRunning(); waited += 250) await sleep(250);
  // Releases the machine, and makes a `login` still waiting for one fail.
  let loggedOut = false;
  for (let attempt = 1; attempt <= 3 && !loggedOut; attempt++) {
    if (attempt > 1) await sleep(2000);
    loggedOut = spawnSync(env.ARGENT_SIM_REMOTE, ['logout'], { stdio: 'ignore', timeout: 60_000 }).status === 0;
  }
  if (!loggedOut && env.ARGENT_SHIM_LOG) {
    try { appendFileSync(env.ARGENT_SHIM_LOG, `${new Date().toISOString()} lease-watchdog: sim-remote logout failed 3 times; session ${env.SIM_REMOTE_SESSION} may still hold a machine\n`); } catch { /* no log */ }
  }
  spawnSync(env.ARGENT_SIM_REMOTE, ['daemon', 'stop'], { stdio: 'ignore', timeout: 30_000 });
  rmSync(path.join(env.HOME || '/tmp', `.sim-remote-daemon-${env.SIM_REMOTE_SESSION}.sock`), { force: true });
  rmSync(dir, { recursive: true, force: true });
}
