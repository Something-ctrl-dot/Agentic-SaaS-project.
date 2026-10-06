/**
 * V2-G.28 — Deterministic fault-injection regression for E4 timeout
 * lifecycle safety.
 *
 * Exercises the pure `decideLifecycleOutcome` state machine that the
 * E4 harness uses to decide whether cleanup may proceed after a
 * polling timeout.
 *
 * No DB, no Temporal, no HTTP, no LLM, no provider, no clock dependency.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { decideLifecycleOutcome } from "./test-research-evaluation";

interface Result { name: string; pass: boolean; detail: string; }
const results: Result[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const SRC = path.join(__dirname, "test-research-evaluation.ts");

interface SimInput { timeoutReached: boolean; cancelRequestOk: boolean; converged: boolean; }
interface SimOutcome { cleanupAllowed: boolean; cleanupDeferred: boolean; cleanupReason: string | null; }

function simulateHarness(input: SimInput): SimOutcome {
  const d = decideLifecycleOutcome(input);
  const cleanupAllowed = d.cleanupDeferred ? false : d.cleanupAllowed;
  return { cleanupAllowed, cleanupDeferred: d.cleanupDeferred, cleanupReason: d.cleanupReason };
}

async function main(): Promise<void> {
  console.log("[E4-LIFECYCLE-FI] Deterministic timeout/cancellation fault-injection");
  const src = fs.readFileSync(SRC, "utf8");

  { const d = decideLifecycleOutcome({ timeoutReached: false, cancelRequestOk: false, converged: false });
    const ok = d.cleanupAllowed === true && d.cleanupDeferred === false && d.cleanupReason === null;
    record("1. no timeout -> cleanup allowed", ok, JSON.stringify(d)); }

  { const d = decideLifecycleOutcome({ timeoutReached: false, cancelRequestOk: true, converged: true });
    const ok = d.cleanupAllowed === true && d.cleanupDeferred === false;
    record("2. no timeout (even with cancel flags) -> cleanup allowed", ok, JSON.stringify(d)); }

  { const d = decideLifecycleOutcome({ timeoutReached: true, cancelRequestOk: true, converged: true });
    const ok = d.cleanupAllowed === true && d.cleanupDeferred === false && d.cleanupReason === null;
    record("3. timeout + converged (cancelOk=true) -> cleanup allowed", ok, JSON.stringify(d)); }

  { const d = decideLifecycleOutcome({ timeoutReached: true, cancelRequestOk: false, converged: true });
    const ok = d.cleanupAllowed === true && d.cleanupDeferred === false;
    record("4. timeout + converged (cancelOk=false) -> cleanup allowed", ok, JSON.stringify(d)); }

  { const d = decideLifecycleOutcome({ timeoutReached: true, cancelRequestOk: true, converged: false });
    const ok = d.cleanupAllowed === false && d.cleanupDeferred === true &&
               d.cleanupReason === "task did not reach terminal status within cancellation grace period";
    record("5. timeout + not converged (cancelOk=true) -> cleanup forbidden", ok, JSON.stringify(d)); }

  { const d = decideLifecycleOutcome({ timeoutReached: true, cancelRequestOk: false, converged: false });
    const ok = d.cleanupAllowed === false && d.cleanupDeferred === true &&
               d.cleanupReason === "cancellation request did not produce a confirmable terminal state";
    record("6. timeout + not converged (cancelOk=false) -> cleanup forbidden", ok, JSON.stringify(d)); }

  { let allOk = true; let detail = "";
    for (const timeoutReached of [true, false]) {
      for (const cancelRequestOk of [true, false]) {
        for (const converged of [true, false]) {
          const d = decideLifecycleOutcome({ timeoutReached, cancelRequestOk, converged });
          const inv1 = d.cleanupAllowed === !d.cleanupDeferred;
          const inv2 = !timeoutReached ? d.cleanupAllowed === true && d.cleanupReason === null : true;
          const inv3 = timeoutReached && !converged
            ? d.cleanupAllowed === false && typeof d.cleanupReason === "string" && d.cleanupReason.length > 0
            : d.cleanupAllowed === true && d.cleanupReason === null;
          if (!(inv1 && inv2 && inv3)) { allOk = false; detail = JSON.stringify({ timeoutReached, cancelRequestOk, converged, d }); break; }
        }
      }
    }
    record("7. exhaustive invariants hold across 8 combinations", allOk, allOk ? "ok" : detail); }

  { let violations = 0;
    for (const cancelRequestOk of [true, false]) {
      const d = decideLifecycleOutcome({ timeoutReached: true, cancelRequestOk, converged: false });
      if (d.cleanupAllowed === true) violations++;
    }
    record("8. safety invariant: non-converged timeout NEVER allows cleanup", violations === 0, `violations=${violations}`); }

  { const d1 = decideLifecycleOutcome({ timeoutReached: true, cancelRequestOk: true, converged: false });
    const d2 = decideLifecycleOutcome({ timeoutReached: true, cancelRequestOk: false, converged: false });
    const ok = d1.cleanupAllowed === d2.cleanupAllowed && d1.cleanupDeferred === d2.cleanupDeferred;
    record("9. non-convergence decision independent of cancel status", ok, `d1=${d1.cleanupDeferred} d2=${d2.cleanupDeferred}`); }

  { const a = decideLifecycleOutcome({ timeoutReached: true, cancelRequestOk: true, converged: false });
    const b = decideLifecycleOutcome({ timeoutReached: true, cancelRequestOk: true, converged: false });
    record("10. deterministic output", JSON.stringify(a) === JSON.stringify(b), "identical"); }

  { const o = simulateHarness({ timeoutReached: true, cancelRequestOk: true, converged: true });
    record("11. simulate A: timeout + converged -> cleanup allowed",
      o.cleanupAllowed === true && o.cleanupDeferred === false, JSON.stringify(o)); }

  { const o = simulateHarness({ timeoutReached: true, cancelRequestOk: true, converged: false });
    record("12. simulate B: timeout + not converged -> deferred",
      o.cleanupAllowed === false && o.cleanupDeferred === true &&
      o.cleanupReason === "task did not reach terminal status within cancellation grace period",
      JSON.stringify(o)); }

  { const o = simulateHarness({ timeoutReached: true, cancelRequestOk: false, converged: false });
    record("13. simulate B': timeout + cancel failed + not converged -> deferred",
      o.cleanupAllowed === false && o.cleanupDeferred === true &&
      o.cleanupReason === "cancellation request did not produce a confirmable terminal state",
      JSON.stringify(o)); }

  { const o = simulateHarness({ timeoutReached: false, cancelRequestOk: false, converged: false });
    record("14. simulate C: COMPLETED before timeout -> cleanup allowed",
      o.cleanupAllowed === true && o.cleanupDeferred === false, JSON.stringify(o)); }

  { const o = simulateHarness({ timeoutReached: false, cancelRequestOk: false, converged: false });
    record("15. simulate D: FAILED before timeout -> cleanup allowed",
      o.cleanupAllowed === true && o.cleanupDeferred === false, JSON.stringify(o)); }

  { const ok = src.includes("export function decideLifecycleOutcome(");
    record("16. decideLifecycleOutcome exported from harness", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("baseReport.cleanupDeferred = decision.cleanupDeferred;") ||
               src.includes("baseReport.cleanupDeferred = true;") && src.includes("baseReport.cleanupDeferred = false;");
    record("17. harness uses helper + literal assignments", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("/api/tasks/${taskId}/cancel");
    record("18. cancel endpoint path referenced", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("requestTaskCancellation(");
    record("19. requestTaskCancellation helper referenced", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("async function waitForTerminal(");
    record("20. waitForTerminal helper referenced", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("const CANCELLATION_GRACE_MS = 60_000;");
    record("21. bounded cancellation grace = 60s", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("const POLL_TIMEOUT_MS = 10 * 60 * 1000;");
    record("22. 10-minute main poll window unchanged", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("if (cleanupAllowed) {") && src.includes("await cleanup(fixture);");
    record("23. cleanup guarded by cleanupAllowed", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("Cleanup DEFERRED (lifecycle safety)");
    record("24. deferral branch prints diagnostic banner", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("[E4]   orgId:     ");
    record("25. deferral branch preserves orgId", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("[E4]   projectId: ");
    record("26. deferral branch preserves projectId", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("[E4]   email:     ");
    record("27. deferral branch preserves email", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("cancellationRequested: r.cancellationRequested,") &&
               src.includes("cancellationRequestStatus: r.cancellationRequestStatus,") &&
               src.includes("cancellationConverged: r.cancellationConverged,") &&
               src.includes("cleanupDeferred: r.cleanupDeferred,") &&
               src.includes("cleanupReason: r.cleanupReason,");
    record("28. JSON report includes all five lifecycle fields", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("taskErrorMessage?: string | null;") &&
               src.includes("async function readTaskError(");
    record("29. V2-G.20 taskErrorMessage / readTaskError preserved", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("usageSummary: UsageSummaryEntry[] | null;");
    record("30. V2-G.21 usageSummary preserved", ok, ok ? "present" : "MISSING"); }

  { const ok = !/UPDATE\s+app\.tasks\s+SET/i.test(src);
    record("31. no raw SQL UPDATE against app.tasks", ok, ok ? "absent" : "PRESENT"); }

  { const ok = !src.includes("handle.cancel()") && !src.includes("import { Client } from '@temporalio/client'");
    record("32. no direct Temporal client/mutation", ok, ok ? "absent" : "PRESENT"); }

  { const ok = src.includes("if (report.cleanupDeferred) {") &&
               src.includes("cleanupAllowed = false;") &&
               src.includes("break;");
    record("33. main() breaks loop + forbids cleanup when deferred", ok, ok ? "present" : "MISSING"); }

  { const ok = src.includes("if (r.cleanupDeferred) infraFailed = true;");
    record("34. deferred cleanup counts as INFRA failure in summary", ok, ok ? "present" : "MISSING"); }

  console.log("");
  console.log("[E4-LIFECYCLE-FI] Results:");
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? "PASS" : "FAIL";
    console.log("  [" + mark + "] " + r.name + ": " + r.detail);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log("");
  console.log("[E4-LIFECYCLE-FI] " + passed + "/" + results.length + " passed");

  if (!allPass) {
    console.log("[E4-LIFECYCLE-FI] SOME TESTS FAILED");
    process.exit(1);
  }
  console.log("[E4-LIFECYCLE-FI] All fault-injection tests passed");
  process.exit(0);
}

main().catch((err) => {
  console.error("[E4-LIFECYCLE-FI] FATAL", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
