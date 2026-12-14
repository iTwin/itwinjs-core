#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const METRIC_SPECS = [
  { key: "fps", label: "FPS", direction: "higher", unit: "fps" },
  { key: "wallFrameP50Ms", label: "Wall frame p50", direction: "lower", unit: "ms" },
  { key: "wallFrameP95Ms", label: "Wall frame p95", direction: "lower", unit: "ms" },
  { key: "cpuMeanMs", label: "CPU mean", direction: "lower", unit: "ms" },
  { key: "cpuP95Ms", label: "CPU p95", direction: "lower", unit: "ms" },
  { key: "sceneMeanMs", label: "Scene mean", direction: "lower", unit: "ms" },
  { key: "frameMeanMs", label: "Frame mean", direction: "lower", unit: "ms" },
  { key: "gpuMemoryBytes", label: "GPU memory", direction: "lower", unit: "bytes" },
  { key: "tileCompletedDelta", label: "Completed tile requests", direction: "lower", unit: "count" },
];

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Compare two `dta_run_benchmark` JSON reports and flag metrics regressing past `thresholdPct`.
 */
export function compareBenchmarkReports(baseline, candidate, opts = {}) {
  const thresholdPct = opts.thresholdPct ?? 5;
  const minMsDelta = opts.minMsDelta ?? 1;
  if (!baseline?.metrics || !candidate?.metrics)
    throw new Error("Both reports must contain a 'metrics' object from dta_run_benchmark.");
  if (baseline.workload && candidate.workload && baseline.workload !== candidate.workload)
    throw new Error(`Workload mismatch: baseline='${baseline.workload}' vs candidate='${candidate.workload}'.`);

  const rows = [];
  const regressions = [];

  for (const spec of METRIC_SPECS) {
    const baseVal = baseline.metrics[spec.key];
    const candVal = candidate.metrics[spec.key];
    if (typeof baseVal !== "number" || typeof candVal !== "number" || !Number.isFinite(baseVal) || !Number.isFinite(candVal))
      continue;

    const delta = round2(candVal - baseVal);
    const belowNoiseFloor = spec.unit === "ms" && Math.abs(delta) < minMsDelta;
    let deltaPct;
    let status = "unchanged";

    if (baseVal === 0) {
      if (candVal === 0 || belowNoiseFloor) {
        deltaPct = 0;
        status = "unchanged";
      } else {
        deltaPct = candVal > 0 ? 100 : -100;
        const regressed = spec.direction === "lower" ? candVal > 0 : candVal < 0;
        status = regressed ? "regressed" : "improved";
      }
    } else {
      deltaPct = round2(((candVal - baseVal) / Math.abs(baseVal)) * 100);
      const regressionPct = spec.direction === "higher" ? -deltaPct : deltaPct;
      if (belowNoiseFloor)
        status = "unchanged";
      else if (regressionPct > thresholdPct)
        status = "regressed";
      else if (regressionPct < -thresholdPct)
        status = "improved";
      else
        status = "unchanged";
    }

    const row = {
      key: spec.key,
      label: spec.label,
      unit: spec.unit,
      direction: spec.direction,
      baseline: round2(baseVal),
      candidate: round2(candVal),
      delta,
      deltaPct,
      status,
    };
    rows.push(row);
    if (status === "regressed")
      regressions.push(row);
  }

  return {
    passed: regressions.length === 0,
    thresholdPct,
    workload: candidate.workload ?? baseline.workload ?? "unknown",
    baselineModel: baseline.iModelName ?? null,
    candidateModel: candidate.iModelName ?? null,
    rows,
    regressions,
  };
}

export function formatComparisonMarkdown(comparison) {
  const verdict = comparison.passed
    ? `PASS (no regressions > ${comparison.thresholdPct}%)`
    : `FAIL (${comparison.regressions.length} regression(s) > ${comparison.thresholdPct}%)`;
  const lines = [
    `### WebMCP Benchmark Comparison: \`${comparison.workload}\` — ${verdict}`,
    "",
    "| Metric | Baseline | Candidate | Delta | Delta % | Status |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const r of comparison.rows) {
    const sign = r.delta > 0 ? "+" : "";
    const pctSign = r.deltaPct > 0 ? "+" : "";
    lines.push(`| ${r.label} (${r.unit}) | ${r.baseline} | ${r.candidate} | ${sign}${r.delta} | ${pctSign}${r.deltaPct}% | ${r.status} |`);
  }
  return lines.join("\n");
}

async function fetchPageTarget(port, urlMatch, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (resp.ok) {
        const targets = await resp.json();
        const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
        const matched = urlMatch
          ? pages.find((t) => (t.url ?? "").includes(urlMatch))
          : pages.find((t) => !(t.url ?? "").startsWith("devtools://")) ?? pages[0];
        if (matched)
          return matched;
      }
    } catch {
      // Retry until deadline while browser/Electron is starting up.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for CDP page target on port ${port}${urlMatch ? ` matching '${urlMatch}'` : ""}.`);
}

/**
 * Connect to a Chrome or Electron DTA renderer via Chrome DevTools Protocol (zero external dependencies).
 */
export async function connectCdp({ port = 9223, urlMatch, timeoutMs = 30_000 } = {}) {
  const target = await fetchPageTarget(port, urlMatch, timeoutMs);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();

  await new Promise((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (ev) => {
      cleanup();
      reject(new Error(`CDP WebSocket connection failed: ${ev?.message ?? "error"}`));
    };
    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
  });

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error)
        reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
      else
        resolve(msg.result);
    }
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  const evaluate = async (expression) => {
    const res = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description
        ?? res.exceptionDetails.text
        ?? "Page evaluation failed";
      throw new Error(desc);
    }
    return res.result?.value;
  };

  const listWebMcpTools = async () => evaluate(`(async () => {
    const api = document.modelContext;
    if (!api || typeof api.getTools !== "function")
      throw new Error("[UNSUPPORTED] document.modelContext.getTools is unavailable in this page.");
    const tools = await api.getTools();
    return Array.from(tools).map((t) => ({
      name: t.name,
      description: t.description ?? "",
      readOnlyHint: t.annotations?.readOnlyHint ?? null,
    }));
  })()`);

  const waitForWebMcpTools = async (minCount = 1, waitTimeoutMs = 30_000) => {
    const deadline = Date.now() + waitTimeoutMs;
    let lastError;
    while (Date.now() < deadline) {
      try {
        const tools = await listWebMcpTools();
        if (Array.isArray(tools) && tools.length >= minCount)
          return tools;
      } catch (err) {
        lastError = err;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(`Timed out waiting for >= ${minCount} WebMCP tools.${lastError ? ` Last error: ${lastError.message}` : ""}`);
  };

  const callWebMcpTool = async (name, args = {}) => {
    const raw = await evaluate(`(async () => {
      const api = document.modelContext;
      if (!api || typeof api.getTools !== "function" || typeof api.executeTool !== "function")
        throw new Error("[UNSUPPORTED] document.modelContext is unavailable in this page.");
      const tools = Array.from(await api.getTools());
      const tool = tools.find((t) => t.name === ${JSON.stringify(name)});
      if (!tool)
        throw new Error("[NOT_FOUND] WebMCP tool '" + ${JSON.stringify(name)} + "' is not registered.");
      try {
        return await api.executeTool(tool, ${JSON.stringify(args)});
      } catch (err) {
        const last = document.dtaWebMcpLastError;
        if (last && last.tool === ${JSON.stringify(name)} && last.message)
          throw new Error(last.message);
        throw err;
      }
    })()`);
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    return raw;
  };

  const close = () => {
    for (const { reject } of pending.values())
      reject(new Error("CDP connection closed."));
    pending.clear();
    ws.close();
  };

  return { target, send, evaluate, listWebMcpTools, waitForWebMcpTools, callWebMcpTool, close };
}

function parseCliFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; ++i) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        ++i;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function saveDataUrlPng(dataUrl, filePath) {
  const prefix = "data:image/png;base64,";
  if (typeof dataUrl !== "string" || !dataUrl.startsWith(prefix))
    throw new Error("Tool result did not contain a PNG dataUrl.");
  writeFileSync(filePath, Buffer.from(dataUrl.slice(prefix.length), "base64"));
}

async function runCli(argv) {
  const { positionals, flags } = parseCliFlags(argv);
  const cmd = positionals[0];

  if (!cmd || cmd === "help" || flags.help) {
    console.log([
      "Usage: node scripts/webmcp-driver.mjs <command> [options]",
      "",
      "Commands:",
      "  list [--port 9223] [--url-match str] [--wait-tools 1]",
      "  call <toolName> [--args '{}'] [--port 9223] [--out file.json] [--save-png out.png]",
      "  benchmark <workload> [--frames 60] [--warmup 10] [--steps 12] [--port 9223] [--out report.json]",
      "  compare <baseline.json> <candidate.json> [--threshold 5] [--json]",
    ].join("\n"));
    return;
  }

  if (cmd === "compare") {
    const basePath = positionals[1];
    const candPath = positionals[2];
    if (!basePath || !candPath)
      throw new Error("Usage: compare <baseline.json> <candidate.json> [--threshold 5] [--json]");
    const baseline = JSON.parse(readFileSync(basePath, "utf8"));
    const candidate = JSON.parse(readFileSync(candPath, "utf8"));
    const thresholdPct = flags.threshold !== undefined ? Number.parseFloat(String(flags.threshold)) : 5;
    const result = compareBenchmarkReports(baseline, candidate, { thresholdPct });
    if (flags.json)
      console.log(JSON.stringify(result, null, 2));
    else
      console.log(formatComparisonMarkdown(result));
    if (!result.passed)
      process.exitCode = 2;
    return;
  }

  const port = flags.port !== undefined ? Number.parseInt(String(flags.port), 10) : 9223;
  const urlMatch = typeof flags["url-match"] === "string" ? flags["url-match"] : undefined;
  const client = await connectCdp({ port, urlMatch });
  try {
    if (cmd === "list") {
      const waitCount = flags["wait-tools"] !== undefined ? Number.parseInt(String(flags["wait-tools"]), 10) : 1;
      const tools = waitCount > 0 ? await client.waitForWebMcpTools(waitCount) : await client.listWebMcpTools();
      console.log(JSON.stringify(tools, null, 2));
      return;
    }

    if (cmd === "call") {
      const toolName = positionals[1];
      if (!toolName)
        throw new Error("Usage: call <toolName> [--args '{}']");
      const toolArgs = typeof flags.args === "string" ? JSON.parse(flags.args) : {};
      await client.waitForWebMcpTools(1);
      const result = await client.callWebMcpTool(toolName, toolArgs);
      if (typeof flags["save-png"] === "string" && result && typeof result === "object")
        saveDataUrlPng(result.dataUrl, flags["save-png"]);
      const printable = typeof flags["save-png"] === "string" && result?.dataUrl
        ? { ...result, dataUrl: `<saved to ${flags["save-png"]}>` }
        : result;
      const jsonText = JSON.stringify(printable, null, 2);
      if (typeof flags.out === "string")
        writeFileSync(flags.out, `${JSON.stringify(result, null, 2)}\n`, "utf8");
      console.log(jsonText);
      return;
    }

    if (cmd === "benchmark") {
      const workload = positionals[1] ?? "steady_frames";
      const toolArgs = { workload };
      if (flags.frames !== undefined)
        toolArgs.frames = Number.parseInt(String(flags.frames), 10);
      if (flags.warmup !== undefined)
        toolArgs.warmupFrames = Number.parseInt(String(flags.warmup), 10);
      if (flags.steps !== undefined)
        toolArgs.steps = Number.parseInt(String(flags.steps), 10);
      await client.waitForWebMcpTools(1);
      const report = await client.callWebMcpTool("dta_run_benchmark", toolArgs);
      const jsonText = JSON.stringify(report, null, 2);
      if (typeof flags.out === "string")
        writeFileSync(flags.out, `${jsonText}\n`, "utf8");
      console.log(jsonText);
      return;
    }

    throw new Error(`Unknown command '${cmd}'. Run with --help for usage.`);
  } finally {
    client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
