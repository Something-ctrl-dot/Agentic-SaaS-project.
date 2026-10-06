/**
 * V2-G.20 — Static regression test for E4 failure observability.
 *
 * Asserts that:
 *   - CaseReport declares `taskErrorMessage`
 *   - a `readTaskError` helper exists and queries app.tasks.error_message
 *   - the helper uses superuserPool (not the HTTP API)
 *   - the FAILED-terminal path captures taskErrorMessage
 *   - the polling-catch path captures taskErrorMessage
 *   - printReport emits a `task_error_message:` line
 *   - the finally-cleanup invariant is preserved
 *
 * Pure source inspection. No DB, no Temporal, no network, no LLM, no clock.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-e4-error-observability.ts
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
  console.log("[E4-ERR] Static failure-observability regression tests");
  const src = fs.readFileSync(SRC, "utf8");

  {
    const ok = src.includes("taskErrorMessage?: string | null;");
    record("1. CaseReport declares `taskErrorMessage`", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = src.includes("async function readTaskError(");
    record("2. readTaskError helper declared", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = src.includes("SELECT error_message FROM app.tasks WHERE id = $1");
    record("3. readTaskError queries app.tasks.error_message", ok, ok ? "present" : "MISSING");
  }

  {
    const idx = src.indexOf("async function readTaskError(");
    const window = idx >= 0 ? src.slice(idx, idx + 500) : "";
    const ok = window.includes("superuserPool.query");
    record("4. readTaskError uses superuserPool (not HTTP)", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = src.includes("if (terminal.status === 'FAILED') {");
    record("5. FAILED-terminal path guarded", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = src.includes("baseReport.taskErrorMessage = await readTaskError(terminal.id);");
    record("6. FAILED path captures via readTaskError(terminal.id)", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = src.includes("baseReport.taskErrorMessage = await readTaskError(created.id);");
    record("7. polling-catch path captures via readTaskError(created.id)", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = src.includes("console.log('  task_error_message: ' + r.taskErrorMessage);");
    record("8. printReport emits task_error_message line", ok, ok ? "present" : "MISSING");
  }

  {
    const finallyIdx = src.indexOf("} finally {");
    const cleanupIdx = src.indexOf("await cleanup(fixture)", finallyIdx);
    const ok = finallyIdx >= 0 && cleanupIdx > finallyIdx;
    record("9. finally-cleanup invariant preserved", ok, `finally@${finallyIdx} cleanup@${cleanupIdx}`);
  }

  {
    const matches = src.match(/taskErrorMessage\?:/g) || [];
    const ok = matches.length === 1;
    record("10. exactly one CaseReport declaration of taskErrorMessage", ok, `count=${matches.length}`);
  }

  console.log("");
  console.log("[E4-ERR] Results:");
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? "PASS" : "FAIL";
    console.log("  [" + mark + "] " + r.name + ": " + r.detail);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log("");
  console.log("[E4-ERR] " + passed + "/" + results.length + " passed");

  if (!allPass) {
    console.log("[E4-ERR] SOME TESTS FAILED");
    process.exit(1);
  }
  console.log("[E4-ERR] All error-observability tests passed");
}

main().catch((err) => {
  console.error("[E4-ERR] FATAL", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
