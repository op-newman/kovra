import type { AgentDriver } from "../../core/src/index.ts";
import { ClaudeCodeDriver, type ClaudeCodeDriverOptions } from "./claude-driver.ts";
import { CodexDriver, type CodexDriverOptions } from "./codex-driver.ts";
import { DshDriver, type DshDriverOptions } from "./dsh-driver.ts";

export * from "./process-utils.ts";
export * from "./acp-client.ts";
export * from "./codex-app-server.ts";
export * from "./codex-driver.ts";
export * from "./claude-driver.ts";
export * from "./dsh-driver.ts";
export * from "./mock-driver.ts";

export interface DefaultDriversOptions {
  codex?: CodexDriverOptions;
  claude?: ClaudeCodeDriverOptions;
  dsh?: DshDriverOptions;
}

export function createDefaultDrivers(options: DefaultDriversOptions = {}): AgentDriver[] {
  return [
    new CodexDriver(options.codex),
    new ClaudeCodeDriver(options.claude),
    new DshDriver(options.dsh),
  ];
}
