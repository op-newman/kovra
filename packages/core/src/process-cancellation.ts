import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

/** Sending a fatal signal is not itself proof that a process group has exited. */
export async function waitForProcessGroupExit(groupId: number): Promise<void> {
  while (true) {
    try { process.kill(-groupId, 0); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
    }
    if (process.platform === "linux") {
      // Container PID 1 can leave orphaned zombies unreaped. They cannot write,
      // so wait for live group members rather than for every PID to disappear.
      try {
        let live = false;
        for (const pid of readdirSync("/proc")) {
          if (!/^\d+$/.test(pid)) continue;
          try {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
            const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
            if (Number(fields[2]) === groupId && fields[0] !== "Z" && fields[0] !== "X") {
              live = true;
              break;
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT" &&
                (err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
          }
        }
        if (!live) return;
      } catch {
        // Inspection failure must not release a lease while a group may live.
      }
    }
    await delay(20);
  }
}
