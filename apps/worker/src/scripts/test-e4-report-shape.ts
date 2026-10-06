/**
 * V2-G.21 — Static regression test for E4 diagnostic report shape.
 *
 * Pure source inspection. No DB, no Temporal, no network, no LLM, no clock.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-e4-report-shape.ts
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
const WRAPPER = path.join(__dirname, "..", "..", "..", "..", "scripts", "run-live-evaluation.sh");

async function main(): Promise<void> {
  console.log("[E4-SHAPE] Static report-shape regression tests");
  const src = fs.readFileSync(SRC, "utf8");
  const wrapper = fs.readFileSync(WRAPPER, "utf8");

  { const ok = src.includes("postedAt: number | null;");
    record("1. CaseReport declares `postedAt`", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("firstPollAt: number | null;");
    record("2. CaseReport declares `firstPollAt`", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("terminalAt: number | null;");
    record("3. CaseReport declares `terminalAt`", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("pollDurationMs: number | null;");
    record("4. CaseReport declares `pollDurationMs`", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("totalDurationMs: number | null;");
    record("5. CaseReport declares `totalDurationMs`", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("usageSummary: UsageSummaryEntry[] | null;");
    record("6. CaseReport declares `usageSummary`", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("function writeJsonReport(");
    record("7. writeJsonReport function declared", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("writeJsonReport(reports, reportPath);");
    record("8. writeJsonReport is called from main()", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("process.env.E4_REPORT_PATH");
    record("9. E4_REPORT_PATH is honored in the runner", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("function resolveSelectedCases(");
    record("10. resolveSelectedCases helper declared", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("return LIVE_CASES.filter(");
    record("11. E4_CASES filter applied to LIVE_CASES", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("E4_CASES references unknown case id(s):");
    record("12. Unknown E4 case handling present", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("for (const liveCase of selectedCases)");
    record("13. main() iterates selectedCases", ok, ok ? "present" : "MISSING"); }
  { const ok = wrapper.includes("test-e6-runtime-precondition.ts");
    record("14. Wrapper invokes E6 preflight", ok, ok ? "present" : "MISSING"); }
  { const ok = wrapper.includes("E6 BLOCKED");
    record("15. Wrapper has explicit E6 BLOCKED abort message", ok, ok ? "present" : "MISSING"); }
  { const abortIdx = wrapper.indexOf("E6 BLOCKED");
    const e4Idx = wrapper.lastIndexOf("test-research-evaluation.ts");
    const ok = abortIdx >= 0 && e4Idx >= 0 && abortIdx < e4Idx;
    record("16. BLOCKED aborts before E4 invocation", ok, `abort@${abortIdx} e4@${e4Idx}`); }
  { const ok = wrapper.includes("E4_REPORT_PATH");
    record("17. Wrapper references E4_REPORT_PATH", ok, ok ? "present" : "MISSING"); }
  { const ok = wrapper.includes("E4_CASES");
    record("18. Wrapper references E4_CASES", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("taskErrorMessage?: string | null;");
    record("19. V2-G.20 taskErrorMessage still declared", ok, ok ? "present" : "MISSING"); }
  { const ok = src.includes("async function readTaskError(");
    record("20. V2-G.20 readTaskError still present", ok, ok ? "present" : "MISSING"); }
  { const finallyIdx = src.indexOf("} finally {");
    const cleanupIdx = src.indexOf("await cleanup(fixture)", finallyIdx);
    const ok = finallyIdx >= 0 && cleanupIdx > finallyIdx;
    record("21. finally-cleanup invariant preserved", ok, `finally@${finallyIdx} cleanup@${cleanupIdx}`); }
  { const loopIdx = src.indexOf("for (const liveCase of selectedCases)");
    const writeIdx = src.indexOf("writeJsonReport(reports, reportPath);");
    const ok = loopIdx >= 0 && writeIdx > loopIdx;
    record("22. report write occurs after the case loop", ok, `loop@${loopIdx} write@${writeIdx}`); }
  { const ok = !src.includes("JSON.stringify(process.env)");
    record("23. no JSON.stringify(process.env) dump", ok, ok ? "absent" : "PRESENT"); }
  { const ok = src.includes("console.log('E4 CASE ' + r.caseId);");
    record("24. existing stdout reporting preserved", ok, ok ? "present" : "MISSING"); }

  console.log("");
  console.log("[E4-SHAPE] Results:");
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? "PASS" : "FAIL";
    console.log("  [" + mark + "] " + r.name + ": " + r.detail);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log("");
  console.log("[E4-SHAPE] " + passed + "/" + results.length + " passed");

  if (!allPass) {
    console.log("[E4-SHAPE] SOME TESTS FAILED");
    process.exit(1);
  }
  console.log("[E4-SHAPE] All report-shape tests passed");
}

main().catch((err) => {
  console.error("[E4-SHAPE] FATAL", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
