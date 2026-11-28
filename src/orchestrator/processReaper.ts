/**
 * Finds and kills processes an agent left behind.
 *
 * Puppeteer starts Chrome detached, as the leader of its own process group,
 * so signalling the agent's process group does not reach it. When an agent
 * is SIGKILLed (force kill after a hung shutdown, the kernel OOM killer,
 * kill -9), its Chrome keeps running and stays in the meeting as a second,
 * silent translator (seen on the VM on 2026-11-28).
 *
 * Every agent is forked with two marker variables. Chrome inherits the
 * agent's environment, so its processes carry them too and can be found
 * through /proc/<pid>/environ even after the agent is gone. This only works
 * on Linux; elsewhere nothing is found and nothing is killed.
 */

import * as fs from "fs";

/** Unique per spawn: `<agentId>#<spawn time>#<random>`. */
export const AGENT_INSTANCE_ENV = "TRANSLATOR_AGENT_INSTANCE";
/** PID of the orchestrator that spawned the agent. */
export const ORCHESTRATOR_PID_ENV = "TRANSLATOR_ORCHESTRATOR_PID";

export interface MarkedProcess {
  pid: number;
  pgid: number | null;
  instance: string;
  orchestratorPid: number | null;
}

export interface ReaperOptions {
  procRoot?: string;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  selfPid?: number;
}

function envValue(environ: string, name: string): string | null {
  const key = `${name}=`;
  let start = environ.startsWith(key) ? 0 : -1;
  if (start < 0) {
    const at = environ.indexOf(`\0${key}`);
    if (at < 0) return null;
    start = at + 1;
  }
  const end = environ.indexOf("\0", start);
  return environ.slice(start + key.length, end < 0 ? undefined : end);
}

function readPgid(procRoot: string, pid: number): number | null {
  try {
    const stat = fs.readFileSync(`${procRoot}/${pid}/stat`, "latin1");
    // "<pid> (<comm>) <state> <ppid> <pgrp> ..."; comm may contain spaces.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const pgid = Number(fields[2]);
    return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
  } catch {
    return null;
  }
}

/** Lists the processes that carry an agent marker. */
export function listMarkedProcesses(procRoot = "/proc"): MarkedProcess[] {
  let names: string[];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return [];
  }
  const found: MarkedProcess[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let environ: string;
    try {
      // Unreadable for other users' processes; those are never ours.
      environ = fs.readFileSync(`${procRoot}/${name}/environ`, "latin1");
    } catch {
      continue;
    }
    const instance = envValue(environ, AGENT_INSTANCE_ENV);
    if (!instance) continue;
    const pid = Number(name);
    const orchestratorPid = Number(envValue(environ, ORCHESTRATOR_PID_ENV));
    found.push({
      pid,
      pgid: readPgid(procRoot, pid),
      instance,
      orchestratorPid:
        Number.isInteger(orchestratorPid) && orchestratorPid > 0
          ? orchestratorPid
          : null,
    });
  }
  return found;
}

/**
 * SIGKILLs every marked process that `match` selects. A process group is
 * killed as a whole only when its leader is one of the selected processes
 * (Chrome's browser process leads its group), which also catches group
 * members whose environment could not be read. The caller's own process and
 * process group are never signalled.
 *
 * @returns the PIDs of the selected processes
 */
export function reapMarkedProcesses(
  match: (p: MarkedProcess) => boolean,
  options: ReaperOptions = {},
): number[] {
  const procRoot = options.procRoot ?? "/proc";
  const kill =
    options.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const selfPid = options.selfPid ?? process.pid;
  const selfPgid = readPgid(procRoot, selfPid);

  const victims = listMarkedProcesses(procRoot).filter(
    (p) => p.pid !== selfPid && match(p),
  );
  const victimPids = new Set(victims.map((p) => p.pid));
  const groups = new Set<number>();
  for (const p of victims) {
    if (p.pgid !== null && p.pgid !== selfPgid && victimPids.has(p.pgid)) {
      groups.add(p.pgid);
    }
  }
  const signal = (pid: number) => {
    try {
      kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  };
  for (const pgid of groups) signal(-pgid);
  for (const p of victims) {
    if (p.pgid === null || !groups.has(p.pgid)) signal(p.pid);
  }
  return victims.map((p) => p.pid);
}

/** True while a process with this PID exists (it may belong to another user). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
