/**
 * Runtime observability report formatters for Kovra.
 *
 * `formatMetricsMarkdown` and `formatMetricsTable` are pure functions: they
 * accept a loosely-typed metrics snapshot and render a Markdown report and a
 * plain-text terminal table respectively. They have zero dependencies, never
 * read the clock, environment, or filesystem, and always produce identical
 * output for identical input (driver and status rows are emitted in a stable,
 * sorted order).
 *
 * The exported `MetricsSnapshotInput` (and its nested input interfaces) is the
 * intentional public boundary: it accepts a superset of plausible field names
 * so a downstream adapter can map a real `KovraMetricsSnapshot` with minimal
 * changes. Every field is optional and every nested collection may be empty or
 * absent.
 */

export interface DriverMetricsInput {
  /** Driver identifier; when omitted on a keyed record, the key is used. */
  driverId?: string;
  driver?: string;
  id?: string;
  name?: string;
  runs?: number;
  started?: number;
  totalRuns?: number;
  completed?: number;
  succeeded?: number;
  completedRuns?: number;
  quotaErrors?: number;
  quotaFailures?: number;
  quotaErrorCount?: number;
  avgDurationMs?: number;
  averageDurationMs?: number;
  meanDurationMs?: number;
  inputTokens?: number;
  promptTokens?: number;
  outputTokens?: number;
  completionTokens?: number;
  costUsd?: number;
  cost?: number;
  totalCostUsd?: number;
}

export interface HandoffMetricsInput {
  total?: number;
  count?: number;
  totalHandoffs?: number;
  byReason?: Record<string, number | null | undefined>;
  reasons?: Record<string, number | null | undefined>;
}

export interface CheckpointMetricsInput {
  captured?: number;
  checkpointsCaptured?: number;
  reverted?: number;
  rollbacks?: number;
  checkpointsReverted?: number;
  total?: number;
}

export interface DagMetricsInput {
  parentTotal?: number;
  parentTasks?: number;
  parents?: number | readonly unknown[];
  childTotal?: number;
  childTasks?: number;
  children?: number | readonly unknown[];
  integrated?: number;
  integratedCount?: number;
  running?: number;
  runningCount?: number;
  blocked?: number;
  blockedCount?: number;
  pending?: number;
  pendingCount?: number;
  failed?: number;
  failedCount?: number;
  cancelled?: number;
  cancelledCount?: number;
  canceled?: number;
}

export interface MetricsSnapshotInput {
  /** Total number of tasks. */
  taskTotal?: number;
  tasks?: number;
  taskCount?: number;
  totalTasks?: number;
  /** Counts keyed by task status, e.g. `{ DONE: 3, FAILED: 1 }`. */
  statusDistribution?: Record<string, number | null | undefined>;
  byStatus?: Record<string, number | null | undefined>;
  /** Alias for `statusDistribution`, as emitted on a real `KovraMetricsSnapshot`. */
  tasksByStatus?: Record<string, number | null | undefined>;
  /** Total number of runs (agent executions). */
  runCount?: number;
  runs?: number;
  totalRuns?: number;
  /** Per-driver statistics, either as a list or keyed by driver id. */
  drivers?: ReadonlyArray<DriverMetricsInput | null> | Record<string, DriverMetricsInput | null> | null;
  /** Handoff totals plus an optional breakdown by reason. */
  handoff?: HandoffMetricsInput | number | null;
  handoffs?: HandoffMetricsInput | number | null;
  /** Alias for the handoff total, as emitted on a real `KovraMetricsSnapshot`. */
  totalHandoffs?: number;
  /** Checkpoint (snapshot / rollback) totals. */
  checkpoint?: CheckpointMetricsInput | number | null;
  checkpoints?: CheckpointMetricsInput | number | null;
  /** Alias for checkpoints captured (runs holding a hidden checkpoint ref). */
  runsWithCheckpoint?: number;
  /** DAG parent / child structural statistics. */
  dag?: DagMetricsInput | null;
}

interface NormalizedDriver {
  id: string;
  runs: number | undefined;
  completed: number | undefined;
  quotaErrors: number | undefined;
  avgDurationMs: number | undefined;
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  costUsd: number | undefined;
}

interface NormalizedCount {
  label: string;
  count: number;
}

interface NormalizedReport {
  summaryRows: Array<[string, string]>;
  status: NormalizedCount[];
  drivers: NormalizedDriver[];
  handoffTotal: number | undefined;
  handoffReasons: NormalizedCount[];
  dag: Array<{ label: string; value: number | undefined }>;
}

/** Preferred display order for the well-known Kovra task statuses. */
const STATUS_ORDER: readonly string[] = [
  "PENDING",
  "BLOCKED",
  "RUNNING",
  "STOPPING",
  "HANDING_OFF",
  "WAITING_APPROVAL",
  "VERIFYING",
  "INTEGRATING",
  "READY_FOR_HUMAN",
  "DONE",
  "CANCELLED",
  "FAILED",
];

const DRIVER_HEADERS: readonly string[] = [
  "Driver",
  "Runs",
  "Completed",
  "Quota errors",
  "Avg duration",
  "Input tokens",
  "Output tokens",
  "Cost (USD)",
];

const DRIVER_ALIGN: ReadonlyArray<"left" | "right"> = [
  "left",
  "right",
  "right",
  "right",
  "right",
  "right",
  "right",
  "right",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Coerces a finite number or a numeric string to a number, else `undefined`. */
function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** Returns the first present numeric value among the given keys. */
function firstNumber(source: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = finiteNumber(source[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Like `firstNumber`, but falls back to array length when a value is a list. */
function countOrLength(source: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = source[key];
    const number = finiteNumber(value);
    if (number !== undefined) return number;
    if (Array.isArray(value)) return value.length;
  }
  return undefined;
}

function firstString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

/** Rounds and formats an integer with locale-independent thousands separators. */
function formatInteger(value: number): string {
  const rounded = Math.round(value);
  const negative = rounded < 0;
  const digits = Math.abs(rounded).toString();
  let grouped = "";
  let seen = 0;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    grouped = digits.charAt(i) + grouped;
    seen += 1;
    if (seen % 3 === 0 && i > 0) grouped = "," + grouped;
  }
  return negative ? "-" + grouped : grouped;
}

function formatCount(value: number | undefined): string {
  return value === undefined ? "n/a" : formatInteger(value);
}

/** Formats a USD amount with between two and four decimals, deterministically. */
function formatUsd(value: number | undefined): string {
  if (value === undefined) return "n/a";
  let text = value.toFixed(4);
  const dot = text.indexOf(".");
  if (dot >= 0) {
    text = text.replace(/0+$/, "");
    if (text.endsWith(".")) text += "00";
    const decimals = text.length - text.indexOf(".") - 1;
    if (decimals < 2) text += "0".repeat(2 - decimals);
  }
  return "$" + text;
}

/** Formats a millisecond duration as a compact, deterministic human string. */
function formatDurationMs(value: number | undefined): string {
  if (value === undefined || value < 0) return "n/a";
  if (value < 1000) return formatInteger(value) + " ms";
  if (value < 60_000) return (value / 1000).toFixed(2) + " s";
  const minutes = Math.floor(value / 60_000);
  const seconds = (value % 60_000) / 1000;
  return minutes + "m " + seconds.toFixed(1) + "s";
}

/** Escapes a value so it can be embedded safely inside a Markdown table cell. */
function escapeCell(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

function normalizeDrivers(source: Record<string, unknown>): NormalizedDriver[] {
  const raw = source["drivers"];
  const drivers: NormalizedDriver[] = [];

  const push = (id: string, entry: Record<string, unknown> | undefined): void => {
    const fields = entry ?? {};
    drivers.push({
      id: id === "" ? "(unknown)" : id,
      runs: firstNumber(fields, ["runs", "started", "totalRuns"]),
      completed: firstNumber(fields, ["completed", "succeeded", "completedRuns"]),
      quotaErrors: firstNumber(fields, ["quotaErrors", "quotaFailures", "quotaErrorCount"]),
      avgDurationMs: firstNumber(fields, ["avgDurationMs", "averageDurationMs", "meanDurationMs"]),
      inputTokens: firstNumber(fields, ["inputTokens", "promptTokens"]),
      outputTokens: firstNumber(fields, ["outputTokens", "completionTokens"]),
      costUsd: firstNumber(fields, ["costUsd", "cost", "totalCostUsd"]),
    });
  };

  if (Array.isArray(raw)) {
    for (const entry of raw as unknown[]) {
      if (isRecord(entry)) {
        push(firstString(entry, ["driverId", "driver", "id", "name"]) ?? "", entry);
      } else if (typeof entry === "string") {
        push(entry, undefined);
      }
    }
  } else if (isRecord(raw)) {
    for (const [key, entry] of Object.entries(raw)) {
      if (isRecord(entry)) {
        push(firstString(entry, ["driverId", "driver", "id", "name"]) ?? key, entry);
      } else {
        push(key, undefined);
      }
    }
  }

  drivers.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return drivers;
}

function statusRank(status: string): number {
  const index = STATUS_ORDER.indexOf(status);
  return index === -1 ? STATUS_ORDER.length : index;
}

function normalizeStatus(source: Record<string, unknown>): NormalizedCount[] {
  const primary = source["statusDistribution"];
  const fallback = source["byStatus"];
  const alias = source["tasksByStatus"];
  const raw = isRecord(primary)
    ? primary
    : isRecord(fallback)
      ? fallback
      : isRecord(alias)
        ? alias
        : undefined;
  if (!raw) return [];

  const counts: NormalizedCount[] = [];
  for (const [label, value] of Object.entries(raw)) {
    const count = finiteNumber(value);
    if (count !== undefined) counts.push({ label, count });
  }

  counts.sort((a, b) => {
    const rankDelta = statusRank(a.label) - statusRank(b.label);
    if (rankDelta !== 0) return rankDelta;
    return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
  });
  return counts;
}

function normalizeReasons(raw: unknown): NormalizedCount[] {
  if (!isRecord(raw)) return [];
  const counts: NormalizedCount[] = [];
  for (const [label, value] of Object.entries(raw)) {
    const count = finiteNumber(value);
    if (count !== undefined) counts.push({ label, count });
  }
  counts.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  return counts;
}

function normalizeSnapshot(snapshot: MetricsSnapshotInput): NormalizedReport {
  const source: Record<string, unknown> = isRecord(snapshot) ? snapshot : {};

  const status = normalizeStatus(source);
  const statusSum = status.length > 0 ? status.reduce((total, entry) => total + entry.count, 0) : undefined;

  const drivers = normalizeDrivers(source);
  const driverRuns = drivers.reduce<number | undefined>(
    (total, entry) => (entry.runs === undefined ? total : (total ?? 0) + entry.runs),
    undefined,
  );

  const handoffRaw = source["handoff"] ?? source["handoffs"] ?? source["totalHandoffs"];
  let handoffTotal: number | undefined;
  let handoffReasons: NormalizedCount[] = [];
  if (typeof handoffRaw === "number") {
    handoffTotal = finiteNumber(handoffRaw);
  } else if (isRecord(handoffRaw)) {
    handoffReasons = normalizeReasons(handoffRaw["byReason"] ?? handoffRaw["reasons"]);
    handoffTotal = firstNumber(handoffRaw, ["total", "count", "totalHandoffs"]);
    if (handoffTotal === undefined && handoffReasons.length > 0) {
      handoffTotal = handoffReasons.reduce((total, entry) => total + entry.count, 0);
    }
  }

  const checkpointRaw = source["checkpoint"] ?? source["checkpoints"] ?? source["runsWithCheckpoint"];
  let checkpointsCaptured: number | undefined;
  let checkpointsReverted: number | undefined;
  if (typeof checkpointRaw === "number") {
    checkpointsCaptured = finiteNumber(checkpointRaw);
  } else if (isRecord(checkpointRaw)) {
    checkpointsCaptured = firstNumber(checkpointRaw, ["captured", "checkpointsCaptured", "total"]);
    checkpointsReverted = firstNumber(checkpointRaw, ["reverted", "rollbacks", "checkpointsReverted"]);
  }

  const dagRaw = source["dag"];
  const dag: Array<{ label: string; value: number | undefined }> = [];
  if (isRecord(dagRaw)) {
    dag.push({ label: "Parent tasks", value: countOrLength(dagRaw, ["parentTotal", "parents", "parentTasks"]) });
    dag.push({ label: "Child tasks", value: countOrLength(dagRaw, ["childTotal", "children", "childTasks"]) });
    dag.push({ label: "Integrated", value: firstNumber(dagRaw, ["integrated", "integratedCount", "merged"]) });
    dag.push({ label: "Running", value: firstNumber(dagRaw, ["running", "runningCount"]) });
    dag.push({ label: "Blocked", value: firstNumber(dagRaw, ["blocked", "blockedCount"]) });
    dag.push({ label: "Pending", value: firstNumber(dagRaw, ["pending", "pendingCount"]) });
    dag.push({ label: "Failed", value: firstNumber(dagRaw, ["failed", "failedCount"]) });
    dag.push({ label: "Cancelled", value: firstNumber(dagRaw, ["cancelled", "cancelledCount", "canceled"]) });
  }

  const taskTotal = firstNumber(source, ["taskTotal", "tasks", "taskCount", "totalTasks"]) ?? statusSum;
  const runCount = firstNumber(source, ["runCount", "runs", "totalRuns"]) ?? driverRuns;

  const summaryRows: Array<[string, string]> = [
    ["Total tasks", formatCount(taskTotal)],
    ["Total runs", formatCount(runCount)],
    ["Total handoffs", formatCount(handoffTotal)],
    ["Checkpoints captured", formatCount(checkpointsCaptured)],
    ["Checkpoints reverted", formatCount(checkpointsReverted)],
  ];

  return { summaryRows, status, drivers, handoffTotal, handoffReasons, dag };
}

function driverCells(driver: NormalizedDriver): string[] {
  return [
    driver.id,
    formatCount(driver.runs),
    formatCount(driver.completed),
    formatCount(driver.quotaErrors),
    formatDurationMs(driver.avgDurationMs),
    formatCount(driver.inputTokens),
    formatCount(driver.outputTokens),
    formatUsd(driver.costUsd),
  ];
}

function renderKeyValue(rows: Array<[string, string]>): string {
  let width = 0;
  for (const [label] of rows) {
    if (label.length > width) width = label.length;
  }
  return rows.map(([label, value]) => label.padEnd(width) + "  " + value).join("\n");
}

function renderGrid(headers: readonly string[], rows: string[][], align: ReadonlyArray<"left" | "right">): string {
  const widths = headers.map((header, column) => {
    let width = header.length;
    for (const row of rows) {
      const cell = row[column] ?? "";
      if (cell.length > width) width = cell.length;
    }
    return width;
  });

  const pad = (cell: string, column: number): string => {
    const width = widths[column] ?? 0;
    const gap = width - cell.length;
    if ((align[column] ?? "left") === "right") return " ".repeat(gap > 0 ? gap : 0) + cell;
    return cell + " ".repeat(gap > 0 ? gap : 0);
  };

  const renderRow = (cells: readonly string[]): string =>
    headers
      .map((_, column) => pad(cells[column] ?? "", column))
      .join("  ")
      .replace(/\s+$/, "");

  const lines: string[] = [renderRow(headers)];
  lines.push(renderRow(widths.map((width, column) => "-".repeat(Math.max(3, width)))));
  for (const row of rows) lines.push(renderRow(row));
  return lines.join("\n");
}

/** Renders a Markdown metrics report. Pure and deterministic. */
export function formatMetricsMarkdown(snapshot: MetricsSnapshotInput): string {
  const report = normalizeSnapshot(snapshot);
  const lines: string[] = [];

  lines.push("# Kovra Metrics Report");
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  for (const [label, value] of report.summaryRows) {
    lines.push("| " + escapeCell(label) + " | " + escapeCell(value) + " |");
  }

  lines.push("");
  lines.push("## Task Status");
  lines.push("");
  if (report.status.length === 0) {
    lines.push("_No task status distribution provided._");
  } else {
    lines.push("| Status | Count |");
    lines.push("| --- | --- |");
    for (const entry of report.status) {
      lines.push("| " + escapeCell(entry.label) + " | " + formatInteger(entry.count) + " |");
    }
  }

  lines.push("");
  lines.push("## Driver Statistics");
  lines.push("");
  if (report.drivers.length === 0) {
    lines.push("_No driver statistics provided._");
  } else {
    lines.push("| " + DRIVER_HEADERS.map(escapeCell).join(" | ") + " |");
    lines.push("| " + DRIVER_HEADERS.map(() => "---").join(" | ") + " |");
    for (const driver of report.drivers) {
      lines.push("| " + driverCells(driver).map(escapeCell).join(" | ") + " |");
    }
  }

  lines.push("");
  lines.push("## Handoffs");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push("| Total handoffs | " + formatCount(report.handoffTotal) + " |");
  for (const entry of report.handoffReasons) {
    lines.push("| " + escapeCell(entry.label) + " | " + formatInteger(entry.count) + " |");
  }
  if (report.handoffTotal === undefined && report.handoffReasons.length === 0) {
    lines.push("| (no handoff data) | n/a |");
  }

  lines.push("");
  lines.push("## DAG Statistics");
  lines.push("");
  const dagRows = report.dag.filter((entry) => entry.value !== undefined);
  if (dagRows.length === 0) {
    lines.push("_No DAG statistics provided._");
  } else {
    lines.push("| Metric | Value |");
    lines.push("| --- | --- |");
    for (const entry of dagRows) {
      lines.push("| " + escapeCell(entry.label) + " | " + formatCount(entry.value) + " |");
    }
  }

  lines.push("");
  return lines.join("\n");
}

/** Renders a plain-text terminal metrics table. Pure and deterministic. */
export function formatMetricsTable(snapshot: MetricsSnapshotInput): string {
  const report = normalizeSnapshot(snapshot);
  const blocks: string[] = [];
  const section = (title: string): void => {
    blocks.push(title);
    blocks.push("-".repeat(title.length));
  };

  blocks.push("Kovra Metrics Report");
  blocks.push("====================");

  blocks.push("");
  section("Summary");
  blocks.push(renderKeyValue(report.summaryRows));

  blocks.push("");
  section("Task Status");
  if (report.status.length === 0) {
    blocks.push("(no status data)");
  } else {
    blocks.push(renderKeyValue(report.status.map((entry) => [entry.label, formatInteger(entry.count)])));
  }

  blocks.push("");
  section("Driver Statistics");
  if (report.drivers.length === 0) {
    blocks.push("(no driver data)");
  } else {
    blocks.push(renderGrid(DRIVER_HEADERS, report.drivers.map(driverCells), DRIVER_ALIGN));
  }

  blocks.push("");
  section("Handoffs");
  blocks.push(renderKeyValue([["Total handoffs", formatCount(report.handoffTotal)]]));
  if (report.handoffReasons.length > 0) {
    blocks.push(renderKeyValue(report.handoffReasons.map((entry) => [entry.label, formatInteger(entry.count)])));
  }

  blocks.push("");
  section("DAG Statistics");
  const dagRows = report.dag.filter((entry) => entry.value !== undefined);
  if (dagRows.length === 0) {
    blocks.push("(no DAG data)");
  } else {
    blocks.push(renderKeyValue(dagRows.map((entry) => [entry.label, formatCount(entry.value)])));
  }

  blocks.push("");
  return blocks.join("\n");
}