import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AGENT_INSTANCE_ENV,
  ORCHESTRATOR_PID_ENV,
  listMarkedProcesses,
  reapMarkedProcesses,
} from "../src/orchestrator/processReaper";

/** Builds a fake /proc with one entry per process. */
function fakeProc(
  root: string,
  procs: Array<{ pid: number; pgid: number; env?: Record<string, string>; comm?: string; unreadable?: boolean }>,
): void {
  for (const p of procs) {
    const dir = path.join(root, String(p.pid));
    fs.mkdirSync(dir);
    const env = { PATH: "/usr/bin", ...(p.env ?? {}) };
    if (!p.unreadable) {
      fs.writeFileSync(
        path.join(dir, "environ"),
        Object.entries(env).map(([k, v]) => `${k}=${v}\0`).join(""),
      );
    }
    fs.writeFileSync(
      path.join(dir, "stat"),
      `${p.pid} (${p.comm ?? "chrome"}) S 1 ${p.pgid} ${p.pgid} 0 -1 4194560 0 0`,
    );
  }
  fs.mkdirSync(path.join(root, "self"), { recursive: true }); // non-numeric entries are skipped
}

describe("processReaper", () => {
  let root: string;
  const A = "room:hi#1#a";
  const B = "room:en#2#b";
  const marked = (instance: string, orchestratorPid = 50) => ({
    [AGENT_INSTANCE_ENV]: instance,
    [ORCHESTRATOR_PID_ENV]: String(orchestratorPid),
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "reaper-"));
    fakeProc(root, [
      { pid: 50, pgid: 50, comm: "node" }, // the orchestrator itself
      { pid: 100, pgid: 100, env: marked(A) }, // Chrome browser of agent A, group leader
      { pid: 101, pgid: 100, env: marked(A), comm: "chrome (renderer)" },
      { pid: 102, pgid: 100, unreadable: true }, // group member whose environ is unreadable
      { pid: 200, pgid: 200, env: marked(B) }, // agent B's Chrome
      { pid: 300, pgid: 300, comm: "bash" }, // unrelated
      { pid: 400, pgid: 300, env: marked(A) }, // marked, but in an unrelated group
      { pid: 500, pgid: 50, env: marked(A) }, // marked, in the orchestrator's group
    ]);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("lists marked processes with their group and orchestrator", () => {
    const list = listMarkedProcesses(root).sort((x, y) => x.pid - y.pid);
    assert.deepEqual(
      list.map((p) => [p.pid, p.pgid, p.instance, p.orchestratorPid]),
      [
        [100, 100, A, 50],
        [101, 100, A, 50],
        [200, 200, B, 50],
        [400, 300, A, 50],
        [500, 50, A, 50],
      ],
    );
  });

  it("kills the agent's Chrome group and lone marked processes, nothing else", () => {
    const signals: Array<[number, string]> = [];
    const pids = reapMarkedProcesses((p) => p.instance === A, {
      procRoot: root,
      selfPid: 50,
      kill: (pid, signal) => signals.push([pid, signal]),
    });
    assert.deepEqual(pids.sort((x, y) => x - y), [100, 101, 400, 500]);
    assert.deepEqual(
      signals.sort((x, y) => x[0] - y[0]),
      [
        [-100, "SIGKILL"], // group 100 (covers unreadable 102)
        [400, "SIGKILL"], // its group leader 300 is not marked: only the process
        [500, "SIGKILL"], // never the orchestrator's own group
      ],
    );
  });

  it("finds nothing when no process matches or /proc is missing", () => {
    const signals: number[] = [];
    const kill = (pid: number) => signals.push(pid);
    assert.deepEqual(reapMarkedProcesses((p) => p.instance === "none", { procRoot: root, selfPid: 50, kill }), []);
    assert.deepEqual(reapMarkedProcesses(() => true, { procRoot: path.join(root, "missing"), selfPid: 50, kill }), []);
    assert.deepEqual(signals, []);
  });

  it("selects orphans of a dead orchestrator only", () => {
    fakeProc(root, [{ pid: 600, pgid: 600, env: marked("old:ar#3#c", 999999) }]);
    const signals: number[] = [];
    const alive = new Set([50]);
    const pids = reapMarkedProcesses(
      (p) => p.orchestratorPid !== 50 && (p.orchestratorPid === null || !alive.has(p.orchestratorPid)),
      { procRoot: root, selfPid: 50, kill: (pid) => signals.push(pid) },
    );
    assert.deepEqual(pids, [600]);
    assert.deepEqual(signals, [-600]);
  });

  it("ignores errors from processes that are already gone", () => {
    assert.doesNotThrow(() =>
      reapMarkedProcesses((p) => p.instance === B, {
        procRoot: root,
        selfPid: 50,
        kill: () => {
          throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        },
      }),
    );
  });
});
