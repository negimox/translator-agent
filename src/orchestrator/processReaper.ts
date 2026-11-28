/**
 * Finds and kills processes that translator agents left behind.
 *
 * Puppeteer starts Chrome detached, as the leader of its own process group,
 * so signalling the agent's process group does not reach it. When an agent
 * is SIGKILLed (force kill after a hung shutdown, the kernel OOM killer,
 * kill -9), its Chrome keeps running, is re-parented to init (or a
 * subreaper) and stays in the meeting as a second, silent translator (seen
 * on the VM on 2026-11-28).
 *
 * Chrome on Linux zeroes its environment block when it sets its process
 * title, so environment markers cannot identify it. Its command line
 * survives. An orphaned agent Chrome is a process group leader owned by this
 * user, started with a Puppeteer temporary profile, whose parent is not a
 * node process any more (init or a subreaper adopted it). Agents themselves
 * are node processes, which keep their environment, so they carry
 * AGENT_MARKER_ENV. This needs /proc (Linux); elsewhere nothing is found and
 * nothing is killed.
 */

import * as fs from "fs";

/** Puppeteer's temporary profile, used when no userDataDir is given. */
const PUPPETEER_PROFILE = "puppeteer_dev_chrome_profile-";
/** Set in the environment of every agent the orchestrator forks. */
export const AGENT_MARKER_ENV = "TRANSLATOR_ORCHESTRATED";
const ORCHESTRATOR_ENTRY = /orchestrator-main\.(?:js|ts)(?:\s|$)/;
const NODE_BINARY = /^(?:\S*\/)?node(?:\d+)?$/;

export interface ReaperOptions {
  procRoot?: string;
  /** Only processes owned by this uid are considered (default: our uid). */
  uid?: number;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

interface ProcInfo {
  pid: number;
  ppid: number;
  pgid: number;
  cmdline: string;
}

function readCmdline(procRoot: string, pid: number): string | null {
  try {
    const raw = fs.readFileSync(`${procRoot}/${pid}/cmdline`, "latin1");
    return raw.replace(/\0+$/, "").replace(/\0/g, " ");
  } catch {
    return null;
  }
}

function readProc(procRoot: string, pid: number, uid?: number): ProcInfo | null {
  try {
    if (uid !== undefined && fs.statSync(`${procRoot}/${pid}`).uid !== uid) {
      return null;
    }
    const stat = fs.readFileSync(`${procRoot}/${pid}/stat`, "latin1");
    // "<pid> (<comm>) <state> <ppid> <pgrp> ..."; comm may contain spaces.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const cmdline = readCmdline(procRoot, pid);
    if (cmdline === null) return null;
    return { pid, ppid: Number(fields[1]), pgid: Number(fields[2]), cmdline };
  } catch {
    return null;
  }
}

function listPids(procRoot: string): number[] {
  try {
    return fs
      .readdirSync(procRoot)
      .filter((name) => /^\d+$/.test(name))
      .map(Number);
  } catch {
    return [];
  }
}

function defaultUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function parentMatches(procRoot: string, ppid: number, pattern: RegExp): boolean {
  if (ppid <= 1) return false;
  const parent = readCmdline(procRoot, ppid);
  return parent !== null && pattern.test(parent);
}

function isNode(cmdline: string): boolean {
  return NODE_BINARY.test(cmdline.split(" ")[0]);
}

function hasAgentMarker(procRoot: string, pid: number): boolean {
  try {
    const env = fs.readFileSync(`${procRoot}/${pid}/environ`, "latin1");
    const entry = `${AGENT_MARKER_ENV}=1\0`;
    return env.startsWith(entry) || env.includes(`\0${entry}`);
  } catch {
    return false;
  }
}

/** Chrome process group leaders started by an agent that is gone. */
export function findOrphanedAgentChromes(options: ReaperOptions = {}): number[] {
  const procRoot = options.procRoot ?? "/proc";
  const uid = options.uid ?? defaultUid();
  const found: number[] = [];
  for (const pid of listPids(procRoot)) {
    const p = readProc(procRoot, pid, uid);
    if (!p || p.pgid !== p.pid) continue;
    if (!p.cmdline.includes("--user-data-dir=") || !p.cmdline.includes(PUPPETEER_PROFILE)) {
      continue;
    }
    if (p.ppid > 1) {
      // Still started by a live node process (its agent, or another script).
      const parent = readCmdline(procRoot, p.ppid);
      if (parent === null || isNode(parent)) continue;
    }
    found.push(pid);
  }
  return found;
}

/** Agent processes whose orchestrator is gone. */
export function findOrphanedAgents(options: ReaperOptions = {}): number[] {
  const procRoot = options.procRoot ?? "/proc";
  const uid = options.uid ?? defaultUid();
  const found: number[] = [];
  for (const pid of listPids(procRoot)) {
    const p = readProc(procRoot, pid, uid);
    if (!p || !isNode(p.cmdline) || !hasAgentMarker(procRoot, pid)) continue;
    if (parentMatches(procRoot, p.ppid, ORCHESTRATOR_ENTRY)) continue;
    found.push(pid);
  }
  return found;
}

function killGroups(pids: number[], options: ReaperOptions): void {
  const kill =
    options.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  for (const pid of pids) {
    try {
      kill(-pid, "SIGKILL");
    } catch {
      try {
        kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}

/** SIGKILLs every orphaned agent Chrome (its whole process group). */
export function reapOrphanedAgentChromes(options: ReaperOptions = {}): number[] {
  const pids = findOrphanedAgentChromes(options);
  killGroups(pids, options);
  return pids;
}

/**
 * SIGKILLs agents left by an orchestrator that is gone (each agent leads its
 * own group). Their Chrome processes become orphans once the agents are
 * dead; call reapOrphanedAgentChromes afterwards. Only call this before this
 * orchestrator has spawned agents: at that point no agent is ours.
 */
export function reapOrphanedAgents(options: ReaperOptions = {}): number[] {
  const pids = findOrphanedAgents(options);
  killGroups(pids, options);
  return pids;
}
