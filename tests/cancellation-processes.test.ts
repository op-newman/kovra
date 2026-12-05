import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { NormalizedAgentEvent, WorkerRunInput } from "../packages/core/src/index.ts";
import { AcpAgentDriver, ClaudeCodeDriver, CodexAppServerClient, CodexDriver, DshDriver } from "../packages/drivers/src/index.ts";
import { GitWorktreeManager } from "../packages/worktree/src/index.ts";

async function until(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await delay(10);
  }
}

function inputFor(dir: string, signal: AbortSignal, runId = "run_cancel"): WorkerRunInput {
  return { runId, taskId: "task_cancel", worktreePath: dir, prompt: "test cancellation", role: "implement", permissionMode: "workspace-write", signal };
}

function commandFor(script: string): string {
  // Test paths are temporary absolute paths. JSON quoting handles spaces on both shells.
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
}

test("verification cancellation before launch does not run the command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kovra-cancel-verify-"));
  try {
    const script = join(dir, "write.mjs");
    writeFileSync(script, `import { writeFileSync } from 'node:fs'; writeFileSync('started', 'yes');`);
    const controller = new AbortController();
    controller.abort();
    const result = await new GitWorktreeManager().runVerification(dir, commandFor(script), 5000, undefined, controller.signal);
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 130);
    assert.equal(existsSync(join(dir, "started")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("verification cancellation waits for a delayed process exit", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kovra-cancel-verify-"));
  try {
    const script = join(dir, "worker.mjs");
    writeFileSync(script, `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => setTimeout(() => { writeFileSync('stopped', 'yes'); process.exit(0); }, 120));
writeFileSync('started', 'yes'); setInterval(() => {}, 1000);`);
    const controller = new AbortController();
    const completion = new GitWorktreeManager().runVerification(dir, commandFor(script), 5000, undefined, controller.signal);
    await until(() => existsSync(join(dir, "started")), "verification never started");
    controller.abort();
    const result = await completion;
    assert.equal(result.exitCode, 130);
    assert.equal(result.ok, false);
    assert.equal(existsSync(join(dir, "stopped")), true, "completion must wait for SIGTERM cleanup");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("verification timeout kills a SIGTERM-resistant descendant before returning", { skip: process.platform === "win32", timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kovra-cancel-tree-"));
  let descendantPid = 0;
  try {
    const descendant = join(dir, "descendant.mjs");
    const script = join(dir, "parent.mjs");
    writeFileSync(descendant, `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeFileSync('descendant-ready', String(process.pid));
setTimeout(() => writeFileSync('late-write', 'should not happen'), 4000);
setInterval(() => {}, 1000);`);
    writeFileSync(script, `import { spawn } from 'node:child_process';
spawn(process.execPath, [${JSON.stringify(descendant)}], { stdio: 'ignore' });
setInterval(() => {}, 1000);`);
    const completion = new GitWorktreeManager().runVerification(dir, commandFor(script), 350);
    await until(() => existsSync(join(dir, "descendant-ready")), "descendant never started");
    descendantPid = Number(readFileSync(join(dir, "descendant-ready"), "utf8"));
    const result = await completion;
    assert.equal(result.exitCode, 124);
    assert.ok(result.durationMs >= 1500, "must wait for SIGKILL escalation, even after the shell exits");
    if (process.platform === "linux") {
      // A reparented zombie may exist until PID 1 reaps it, but can no longer execute.
      try { assert.equal(readFileSync(`/proc/${descendantPid}/stat`, "utf8").split(") ")[1]?.[0], "Z"); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    }
    assert.equal(existsSync(join(dir, "late-write")), false);
  } finally {
    if (descendantPid) { try { process.kill(descendantPid, "SIGKILL"); } catch { /* Already stopped. */ } }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pre-cancelled CLI and ACP runs never launch executables", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kovra-cancel-drivers-"));
  try {
    const binary = join(dir, "agent");
    writeFileSync(binary, `#!/bin/sh\necho started > '${join(dir, "started")}'\n`);
    chmodSync(binary, 0o755);
    const controller = new AbortController();
    controller.abort();
    const drivers = [
      new CodexDriver({ binaryPath: binary, transport: "exec" }),
      new ClaudeCodeDriver({ binaryPath: binary }),
      new DshDriver({ binaryPath: binary, mode: "headless" }),
      new AcpAgentDriver({ command: binary, binaryPath: binary, args: [], profile: { id: "test-acp", displayName: "Test", protocol: "acp", costTier: 1, qualityTier: 1, strengths: ["implement"], command: binary } }),
    ];
    for (const driver of drivers) {
      const events: NormalizedAgentEvent[] = [];
      for await (const event of driver.startRun(inputFor(dir, controller.signal))) events.push(event);
      assert.equal(events.length, 0);
    }
    assert.equal(existsSync(join(dir, "started")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Codex exec cancellation waits for its process cleanup before ending the stream", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kovra-cancel-exec-"));
  try {
    const binary = join(dir, "codex-stub");
    writeFileSync(binary, `#!${process.execPath}
const fs = require('node:fs');
process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync('stopped', 'yes'); process.exit(0); }, 120));
console.log(JSON.stringify({type:'thread.started', thread_id:'stub'}));
setInterval(() => {}, 1000);
`);
    chmodSync(binary, 0o755);
    const controller = new AbortController();
    const driver = new CodexDriver({ binaryPath: binary, transport: "exec" });
    let started = false;
    const completion = (async () => {
      for await (const event of driver.startRun(inputFor(dir, controller.signal))) {
        if (event.type === "session_started") started = true;
      }
    })();
    await until(() => started, "Codex exec stub never started");
    controller.abort();
    await driver.interrupt("run_cancel");
    await completion;
    assert.equal(existsSync(join(dir, "stopped")), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Codex app-server waits for turn/completed after interrupt acknowledgement and leaves siblings alive", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kovra-cancel-app-"));
  const script = join(dir, "server.mjs");
  writeFileSync(script, `import { createInterface } from 'node:readline';
import { existsSync, writeFileSync } from 'node:fs';
const send = x => console.log(JSON.stringify({jsonrpc:'2.0', ...x}));
let seq = 0;
createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') send({id:m.id,result:{}});
 if (m.method === 'thread/start') send({id:m.id,result:{thread:{id:'thread_'+(++seq)}}});
 if (m.method === 'turn/start') {
   const threadId=m.params.threadId, turnId='turn_'+threadId;
   send({id:m.id,result:{turn:{id:turnId}}});
   send({method:'turn/started',params:{threadId,turn:{id:turnId}}});
 }
 if (m.method === 'turn/interrupt') {
   const {threadId,turnId}=m.params;
   send({id:m.id,result:{}});
   writeFileSync('interrupt-acked',threadId);
   const timer=setInterval(() => {
     if (!existsSync('allow-completion')) return;
     clearInterval(timer);
     send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'interrupted'}}});
   },10);
 }
});
`);
  const client = new CodexAppServerClient({ binaryPath: process.execPath, cwd: dir, spawnFn: () => spawn(process.execPath, [script], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] }) });
  const controller = new AbortController();
  let started = false;
  let settled = false;
  let completion: Promise<void> | undefined;
  try {
    completion = (async () => {
      for await (const event of client.runTurn(inputFor(dir, controller.signal))) {
        if (event.type === "session_started") started = true;
      }
      settled = true;
    })();
    await until(() => started, "app-server turn never started");
    controller.abort();
    await until(() => existsSync(join(dir, "interrupt-acked")), "interrupt RPC was not acknowledged");
    await delay(25);
    assert.equal(settled, false, "an RPC ack cannot be used as proof the turn stopped");
    assert.equal(client.isAlive(), true);
    writeFileSync(join(dir, "allow-completion"), "yes");
    await completion;
    assert.equal(settled, true);
    assert.equal(client.isAlive(), true, "stopping one turn must not terminate the shared server");
  } finally {
    await client.dispose();
    await completion;
    rmSync(dir, { recursive: true, force: true });
  }
});


test("ACP cancellation waits for process exit during a pending session/prompt", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kovra-cancel-acp-"));
  const binary = join(dir, "acp-stub");
  writeFileSync(binary, `#!${process.execPath}
const fs = require('node:fs');
const send = x => console.log(JSON.stringify({jsonrpc:'2.0', ...x}));
process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync('stopped', 'yes'); process.exit(0); }, 120));
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') send({id:m.id,result:{}});
 if (m.method === 'session/new') send({id:m.id,result:{sessionId:'session_test'}});
 if (m.method === 'session/prompt') fs.writeFileSync('prompt-started', 'yes');
});
`);
  chmodSync(binary, 0o755);
  const controller = new AbortController();
  const driver = new AcpAgentDriver({ command: binary, binaryPath: binary, args: [], profile: { id: "test-acp", displayName: "Test", protocol: "acp", costTier: 1, qualityTier: 1, strengths: ["implement"], command: binary } });
  let completion: Promise<void> | undefined;
  try {
    completion = (async () => { for await (const event of driver.startRun(inputFor(dir, controller.signal))) void event; })();
    await until(() => existsSync(join(dir, "prompt-started")), "ACP session prompt never started");
    controller.abort();
    await driver.interrupt("run_cancel");
    assert.equal(existsSync(join(dir, "stopped")), true, "interrupt must wait for process cleanup");
    await completion;
  } finally {
    controller.abort();
    await completion;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows verification cancellation kills descendant process trees cleanly before returning", { skip: process.platform !== "win32", timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kovra-cancel-win-tree-"));
  let descendantPid = 0;
  try {
    const descendant = join(dir, "descendant.mjs");
    const script = join(dir, "parent.mjs");
    writeFileSync(
      descendant,
      `import { writeFileSync } from 'node:fs';
writeFileSync('descendant-ready', String(process.pid));
setTimeout(() => writeFileSync('late-write', 'should not happen'), 1500);
setInterval(() => {}, 1000);`,
    );
    writeFileSync(
      script,
      `import { spawn } from 'node:child_process';
spawn(process.execPath, [${JSON.stringify(descendant)}], { stdio: 'ignore' });
setInterval(() => {}, 1000);`,
    );
    const controller = new AbortController();
    const completion = new GitWorktreeManager().runVerification(dir, commandFor(script), 10000, undefined, controller.signal);
    await until(() => existsSync(join(dir, "descendant-ready")), "Windows descendant never started");
    descendantPid = Number(readFileSync(join(dir, "descendant-ready"), "utf8"));
    controller.abort();
    const result = await completion;
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 130);
    await delay(1800);
    assert.equal(existsSync(join(dir, "late-write")), false, "Cancelled Windows descendant must not keep running");
  } finally {
    if (descendantPid) {
      try {
        process.kill(descendantPid);
      } catch {
        // Already exited.
      }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
