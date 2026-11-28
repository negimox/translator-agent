/**
 * Free-memory probe for admission control.
 */

import * as fs from "fs";
import * as os from "os";

/**
 * MemAvailable in MB from /proc/meminfo (Linux), which counts reclaimable
 * page cache, unlike MemFree. Falls back to os.freemem() elsewhere.
 */
export function availableMemoryMb(
  readMeminfo: () => string = () => fs.readFileSync("/proc/meminfo", "utf8"),
): number {
  try {
    const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readMeminfo());
    if (match) return Math.floor(Number(match[1]) / 1024);
  } catch {
    /* not Linux */
  }
  return Math.floor(os.freemem() / (1024 * 1024));
}
