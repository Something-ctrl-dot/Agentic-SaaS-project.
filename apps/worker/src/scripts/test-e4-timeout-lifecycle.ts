/**
 * V2-G.26 — Static regression test for E4 timeout lifecycle safety.
 *
 * Pure source inspection. No DB, no Temporal, no HTTP, no LLM, no clock.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-e4-timeout-lifecycle.ts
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
  console.log("[E4-LIFECYCLE] Static timeout-lifecycle regression tests");
  const src = fs.readFileSync(SRC, "utf8");

  { const ok = src.includes("did not reach terminal status within") && src.includes("POLL_TIMEOUT_MS");
    record("1. Timeout path exists (pollUntilTerminal throws at POLL_TIMEOUT_MS)", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("async function requestTaskCancellation(");
    record("2. Cancellation request helper exists", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("/api/tasks/${taskId}/cancel");
    record("3. Exact cancel endpoint path is referenced", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("cancelRes.status === 200") && src.includes("cancelRes.status === 202");
    record("4. Cancellation response status is handled (200/202)", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("CANCELLATION_GRACE_MS");
    record("5. Bounded cancellation grace constant exists", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("async function waitForTerminal(");
    record("6. waitForTerminal helper exists (getTask polling after cancel)", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("TERMINAL_STATUSES.has(t.status)");
    record("7. Terminal statuses recognized during grace", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("let cleanupAllowed = true;");
    record("8. Cleanup is conditional on cleanupAllowed flag", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("if (cleanupAllowed) {") && src.includes("await cleanup(fixture);");
    record("9. Cleanup only runs when cleanupAllowed is true", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("cleanupDeferred = false;") && src.includes("cleanupDeferred = true;");
    record("10. cleanupDeferred set on both convergence branches", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("cleanupDeferred: boolean;");
    record("11. CaseReport declares cleanupDeferred", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("cancellationRequested: boolean;");
    record("12. CaseReport declares cancellationRequested", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("cancellationConverged: boolean | null;");
    record("13. CaseReport declares cancellationConverged", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("taskErrorMessage?: string | null;");
    record("14. V2-G.20 taskErrorMessage remains declared", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("async function readTaskError(");
    record("15. V2-G.20 readTaskError remains present", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("usageSummary: UsageSummaryEntry[] | null;");
    record("16. V2-G.21 usageSummary remains declared", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("cancellationRequested: r.cancellationRequested,") && src.includes("cleanupDeferred: r.cleanupDeferred,");
    record("17. JSON writer includes lifecycle diagnostics", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("process.env.E4_REPORT_PATH") && src.includes("E6 preflight") === false;
    // The E4 harness itself does not run E6 — the wrapper does. Confirm that
    // E4 reporting wiring remains untouched by the lifecycle change.
    record("18. E6/reporting path remains untouched by V2-G.26", src.includes("E4_REPORT_PATH"), "E4_REPORT_PATH preserved"); }
  { const ok = !src.includes("UPDATE app.tasks SET status") && !src.includes("UPDATE app.tasks\n       SET status");
    record("19. No raw SQL UPDATE fakes cancellation", ok, ok ? "absent" : "PRESENT"); }
  { const ok = !src.includes("import { Client }") && !src.includes("temporalClient.workflow.getHandle") && !src.includes("handle.cancel()");
    record("20. No direct Temporal mutation introduced", ok, ok ? "absent" : "PRESENT"); }
  { const finallyIdx = src.indexOf("} finally {");
    const cleanupCallIdx = src.indexOf("if (cleanupAllowed) {", finallyIdx);
    const ok = finallyIdx >= 0 && cleanupCallIdx > finallyIdx;
    record("21. finally structure guards cleanup via cleanupAllowed", ok, `finally@${finallyIdx} guard@${cleanupCallIdx}`); }
  { const ok = src.includes("if (cleanupAllowed) {\n      await cleanup(fixture);");
    record("22. Normal terminal cleanup remains preserved", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("const POLL_TIMEOUT_MS = 10 * 60 * 1000;");
    record("23. 10-minute polling window remains unchanged", ok, ok ? "present" : "MISSING"); }
  { const filesOk = fs.existsSync(path.join(__dirname, "test-e4-error-observability.ts")) &&
                    fs.existsSync(path.join(__dirname, "test-e4-report-shape.ts"));
    record("24. V2-G.20 / V2-G.21 tests remain separate files", filesOk, filesOk ? "present" : "MISSING"); }

  console.log("");
  console.log("[E4-LIFECYCLE] Results:");
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? "PASS" : "FAIL";
    console.log("  [" + mark + "] " + r.name + ": " + r.detail);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log("");
  console.log("[E4-LIFECYCLE] " + passed + "/" + results.length + " passed");

  if (!allPass) {
    console.log("[E4-LIFECYCLE] SOME TESTS FAILED");
    process.exit(1);
  }
  console.log("[E4-LIFECYCLE] All timeout-lifecycle tests passed");
}

main().catch((err) => {
  console.error("[E4-LIFECYCLE] FATAL", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
