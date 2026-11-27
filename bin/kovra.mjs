#!/usr/bin/env node
import { runCli } from "../packages/cli/src/index.ts";

const exitCode = await runCli(process.argv.slice(2));
process.exitCode = exitCode;
