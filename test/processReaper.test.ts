import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AGENT_MARKER_ENV,
  findOrphanedAgentChromes,
  findOrphanedAgents,
  reapOrphanedAgentChromes,
  reapOrphanedAgents,
} from "../src/orchestrator/processReaper";

const PROFILE = "--user-data-dir=/tmp/puppeteer_dev_chrome_profile-HTJjoH";
const CHROME = "/home/padmin/.cache/puppeteer/chrome-headless-shell/linux-127.0.6533.88/chrome-headless-shell-linux64/chrome-headless-shell";

/**
 * Builds a fake /proc. Processes without `env` get a zeroed environ, like
 * Chrome on Linux (it wipes it for its process title); node keeps its own.
 */
function fakeProc(
  root: string,
  procs: Array<{ pid: number; ppid: number; pgid: number; cmd: string[]; env?: Record<string, string> }>,
): void {
  for (const p of procs) {
    const dir = path.join(root, String(p.pid));
    fs.mkdirSync(dir);
    const env = p.env ? Object.entries({ PATH: "/usr/bin", ...p.env }).map(([k, v]) => `${k}=${v}\0`).join("") : Buffer.alloc(64);
    fs.writeFileSync(path.join(dir, "environ"), env);
    fs.writeFileSync(path.join(dir, "cmdline"), p.cmd.join("\0") + "\0");
    const comm = path.basename(p.cmd[0]).slice(0, 15);
    fs.writeFileSync(
      path.join(dir, "stat"),
      `${p.pid} (${comm}) S ${p.ppid} ${p.pgid} ${p.pgid} 0 -1 4194560 0 0`,
    );
  }
  fs.mkdirSync(path.join(root, "self"), { recursive: true }); // non-numeric entries are skipped
}

describe("processReaper", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "reaper-"));
    fakeProc(root, [
      { pid: 1, ppid: 0, pgid: 1, cmd: ["/sbin/init"] },
      { pid: 50, ppid: 1, pgid: 50, cmd: ["node", "/home/padmin/translator-agent/dist/orchestrator-main.js"] },
      // live agent 60 and its Chrome group 61 (renderer 62 shares the group)
      { pid: 60, ppid: 50, pgid: 60, cmd: ["/usr/bin/node", "/home/padmin/translator-agent/dist/index.js"], env: { [AGENT_MARKER_ENV]: "1" } },
      { pid: 61, ppid: 60, pgid: 61, cmd: [CHROME, "--headless", PROFILE, "--remote-debugging-port=0"] },
      { pid: 62, ppid: 61, pgid: 61, cmd: [CHROME, "--type=renderer", PROFILE] },
      // Chrome of a SIGKILLed agent: re-parented to init, still leads its group
      { pid: 71, ppid: 1, pgid: 71, cmd: [CHROME, "--headless", PROFILE] },
      { pid: 72, ppid: 71, pgid: 71, cmd: [CHROME, "--type=zygote", PROFILE] },
      // re-parented to a user systemd (subreaper) instead
      { pid: 80, ppid: 1, pgid: 80, cmd: ["/lib/systemd/systemd", "--user"] },
      { pid: 81, ppid: 80, pgid: 81, cmd: [CHROME, "--headless", PROFILE] },
      // Chrome without a Puppeteer profile (Jibri's, say): never ours
      { pid: 90, ppid: 1, pgid: 90, cmd: ["/usr/bin/google-chrome", "--user-data-dir=/home/jibri/.config/chrome"] },
      // agent whose orchestrator died, and a dev agent run by hand (no marker)
      { pid: 100, ppid: 1, pgid: 100, cmd: ["node", "/home/padmin/translator-agent/dist/index.js"], env: { [AGENT_MARKER_ENV]: "1" } },
      { pid: 110, ppid: 1, pgid: 110, cmd: ["bash"] },
      { pid: 111, ppid: 110, pgid: 111, cmd: ["node", "-r", "ts-node/register", "src/index.ts"] },
      { pid: 112, ppid: 111, pgid: 112, cmd: [CHROME, "--headless", PROFILE] },
      // another live Puppeteer script and its Chrome
      { pid: 120, ppid: 110, pgid: 120, cmd: ["/home/padmin/.local/bin/node22", "driver.js"] },
      { pid: 121, ppid: 120, pgid: 121, cmd: [CHROME, "--headless", PROFILE] },
    ]);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("finds Chrome groups whose agent is gone, not those of live agents", () => {
    assert.deepEqual(findOrphanedAgentChromes({ procRoot: root }).sort((a, b) => a - b), [71, 81]);
  });

  it("kills each orphaned Chrome's whole process group", () => {
    const signals: Array<[number, string]> = [];
    const pids = reapOrphanedAgentChromes({ procRoot: root, kill: (pid, s) => signals.push([pid, s]) });
    assert.deepEqual(pids.sort((a, b) => a - b), [71, 81]);
    assert.deepEqual(signals.sort((a, b) => a[0] - b[0]), [[-81, "SIGKILL"], [-71, "SIGKILL"]].sort((a, b) => (a[0] as number) - (b[0] as number)));
  });

  it("only considers processes of the given user", () => {
    assert.deepEqual(findOrphanedAgentChromes({ procRoot: root, uid: 987654 }), []);
    assert.deepEqual(findOrphanedAgents({ procRoot: root, uid: 987654 }), []);
  });

  it("finds orchestrated agents whose orchestrator is gone, never hand-run ones", () => {
    assert.deepEqual(findOrphanedAgents({ procRoot: root }), [100]);
    const signals: number[] = [];
    reapOrphanedAgents({ procRoot: root, kill: (pid) => signals.push(pid) });
    assert.deepEqual(signals, [-100]);
  });

  it("falls back to the process when its group cannot be signalled", () => {
    const signals: number[] = [];
    reapOrphanedAgentChromes({
      procRoot: root,
      kill: (pid) => {
        signals.push(pid);
        if (pid < 0) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      },
    });
    assert.deepEqual(signals.sort((a, b) => a - b), [-81, -71, 71, 81]);
  });

  it("finds nothing without /proc", () => {
    const missing = path.join(root, "missing");
    assert.deepEqual(findOrphanedAgentChromes({ procRoot: missing }), []);
    assert.deepEqual(reapOrphanedAgents({ procRoot: missing, kill: () => assert.fail("no kill") }), []);
  });
});
