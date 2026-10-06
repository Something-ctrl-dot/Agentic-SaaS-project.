/**
 * V2-G.15 — Static regression test for E4 polling window.
 *
 * Asserts that:
 *   - POLL_TIMEOUT_MS is exactly 10 * 60 * 1000 (10 minutes)
 *   - POLL_INTERVAL_MS is unchanged (3000)
 *   - TERMINAL_STATUSES still includes COMPLETED, FAILED, CANCELLED
 *   - the polling loop still throws with a timeout message referencing the constant
 *
 * Pure source inspection. No DB, no Temporal, no network, no LLM, no clock.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-e4-polling-window.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import * as fs from "node:fs";
import * as path from "node:path";

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const SRC = path.join(__dirname, "test-research-evaluation.ts");

async function main(): Promise<void> {
  console.log("[E4-POLLING] Static polling-window regression tests");
  const src = fs.readFileSync(SRC, "utf8");

  {
    const ok = src.includes("const POLL_TIMEOUT_MS = 10 * 60 * 1000;");
    record(
      "1. POLL_TIMEOUT_MS equals 10 * 60 * 1000",
      ok,
      ok ? "matches" : "MISMATCH"
    );
  }

  {
    const ok = src.includes("const POLL_INTERVAL_MS = 3000;");
    record(
      "2. POLL_INTERVAL_MS unchanged at 3000",
      ok,
      ok ? "matches" : "MISMATCH"
    );
  }

  {
    const ok = src.includes(
      "const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);"
    );
    record(
      "3. TERMINAL_STATUSES unchanged",
      ok,
      ok ? "matches" : "MISMATCH"
    );
  }

  {
    const ok = src.includes("Date.now() + POLL_TIMEOUT_MS");
    record(
      "4. polling deadline still uses POLL_TIMEOUT_MS",
      ok,
      ok ? "present" : "MISSING"
    );
  }

  {
    const ok = src.includes("did not reach terminal status within");
    record(
      "5. timeout error message preserved",
      ok,
      ok ? "present" : "MISSING"
    );
  }

  {
    const matches = src.match(/const POLL_TIMEOUT_MS = [^;]+;/g) || [];
    const ok = matches.length === 1;
    record(
      "6. exactly one POLL_TIMEOUT_MS declaration",
      ok,
      "count=" + matches.length
    );
  }

  console.log("");
  console.log("[E4-POLLING] Results:");
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? "PASS" : "FAIL";
    console.log("  [" + mark + "] " + r.name + ": " + r.detail);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log("");
  console.log("[E4-POLLING] " + passed + "/" + results.length + " passed");

  if (!allPass) {
    console.log("[E4-POLLING] SOME TESTS FAILED");
    process.exit(1);
  }
  console.log("[E4-POLLING] All polling-window tests passed");
}

main().catch((err) => {
  console.error("[E4-POLLING] FATAL", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
