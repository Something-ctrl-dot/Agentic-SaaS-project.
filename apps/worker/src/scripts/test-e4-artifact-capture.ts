/**
 * V2-G.17 — Static regression test for live artifact capture fidelity.
 *
 * Asserts that:
 *   - ResearchCompanyWorkflowOutput declares `claims` and `sources`
 *   - the workflow trims source text via `text: ''` before returning
 *   - the workflow still calls verifyBriefActivity with the FULL sources
 *     (trimming happens AFTER verification)
 *   - E4's buildArtifact() populates artifact.claims and artifact.sources
 *
 * Pure source inspection. No DB, no Temporal, no network, no LLM, no clock.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-e4-artifact-capture.ts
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

const WORKFLOW = path.join(__dirname, "..", "workflows", "researchCompanyWorkflow.ts");
const E4 = path.join(__dirname, "test-research-evaluation.ts");

async function main(): Promise<void> {
  console.log("[E4-CAPTURE] Static artifact-capture regression tests");
  const wf = fs.readFileSync(WORKFLOW, "utf8");
  const e4 = fs.readFileSync(E4, "utf8");

  {
    const ok = wf.includes("  claims: Claim[];");
    record("1. workflow output type declares `claims: Claim[]`", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = wf.includes("  sources: SourceRecord[];");
    record("2. workflow output type declares `sources: SourceRecord[]`", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = wf.includes("text: ''");
    record("3. workflow trims source text via `text: ''`", ok, ok ? "present" : "MISSING");
  }

  {
    const idxVerify = wf.indexOf("verifyBriefActivity({");
    const idxTrim = wf.indexOf("trimmedSources");
    const ok = idxVerify >= 0 && idxTrim > idxVerify;
    record(
      "4. trimming happens AFTER verifyBriefActivity",
      ok,
      `verify@${idxVerify} trim@${idxTrim}`
    );
  }

  {
    const ok = wf.includes("claims: allClaims,");
    record("5. workflow return object includes `claims: allClaims`", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = wf.includes("sources: trimmedSources,");
    record("6. workflow return object includes `sources: trimmedSources`", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = e4.includes("  claims?: unknown[];");
    record("7. E4 WorkflowOutput declares `claims?`", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = e4.includes("  sources?: unknown[];");
    record("8. E4 WorkflowOutput declares `sources?`", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = e4.includes("claims: Array.isArray(claims)");
    record("9. buildArtifact populates artifact.claims with array guard", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = e4.includes("sources: Array.isArray(sources)");
    record("10. buildArtifact populates artifact.sources with array guard", ok, ok ? "present" : "MISSING");
  }

  console.log("");
  console.log("[E4-CAPTURE] Results:");
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? "PASS" : "FAIL";
    console.log("  [" + mark + "] " + r.name + ": " + r.detail);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log("");
  console.log("[E4-CAPTURE] " + passed + "/" + results.length + " passed");

  if (!allPass) {
    console.log("[E4-CAPTURE] SOME TESTS FAILED");
    process.exit(1);
  }
  console.log("[E4-CAPTURE] All artifact-capture tests passed");
}

main().catch((err) => {
  console.error("[E4-CAPTURE] FATAL", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
