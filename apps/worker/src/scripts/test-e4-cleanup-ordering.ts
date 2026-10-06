/**
 * V2-G.13 — Static regression test for E4 cleanup ordering.
 *
 * Asserts that cleanup() in test-research-evaluation.ts deletes rows in
 * exactly this order:
 *   1. app.audit_events
 *   2. app.llm_usage        (added in V2-G.13)
 *   3. app.organizations
 *   4. auth.users
 *
 * Also asserts cleanup() is still invoked inside a `finally` block.
 *
 * Pure source inspection. No DB, no Temporal, no network, no LLM, no clock.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-e4-cleanup-ordering.ts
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

function readSource(): string {
  return fs.readFileSync(SRC, "utf8");
}

function extractCleanupBody(src: string): string {
  const start = src.indexOf("async function cleanup(");
  if (start < 0) throw new Error("cleanup function not found");
  const end = src.indexOf("\n}\n", start);
  if (end < 0) throw new Error("cleanup function end not found");
  return src.slice(start, end + 2);
}

async function main(): Promise<void> {
  console.log("[E4-CLEANUP] Static cleanup-ordering regression tests");
  const src = readSource();
  const cleanup = extractCleanupBody(src);

  {
    const ok = cleanup.includes("DELETE FROM app.audit_events");
    record("1. audit_events deletion present", ok, ok ? "present" : "MISSING");
  }

  {
    const ok = cleanup.includes("DELETE FROM app.llm_usage");
    record("2. llm_usage deletion present", ok, ok ? "present" : "MISSING");
  }

  {
    const idxLlm = cleanup.indexOf("DELETE FROM app.llm_usage");
    const idxOrg = cleanup.indexOf("DELETE FROM app.organizations");
    const ok = idxLlm >= 0 && idxOrg >= 0 && idxLlm < idxOrg;
    record(
      "3. llm_usage deletion before organizations deletion",
      ok,
      "llm_usage@" + idxLlm + " organizations@" + idxOrg
    );
  }

  {
    const ok = cleanup.includes("DELETE FROM auth.users");
    record("4. auth.users deletion present", ok, ok ? "present" : "MISSING");
  }

  {
    const finallyIdx = src.indexOf("} finally {");
    const callIdx = src.indexOf("await cleanup(fixture)", finallyIdx);
    const ok = finallyIdx >= 0 && callIdx > finallyIdx;
    record(
      "5. cleanup invoked inside finally",
      ok,
      "finally@" + finallyIdx + " call@" + callIdx
    );
  }

  {
    const idxAudit = cleanup.indexOf("DELETE FROM app.audit_events");
    const idxLlm = cleanup.indexOf("DELETE FROM app.llm_usage");
    const idxOrg = cleanup.indexOf("DELETE FROM app.organizations");
    const idxUsers = cleanup.indexOf("DELETE FROM auth.users");
    const ok =
      idxAudit >= 0 && idxLlm >= 0 && idxOrg >= 0 && idxUsers >= 0 &&
      idxAudit < idxLlm && idxLlm < idxOrg && idxOrg < idxUsers;
    record(
      "6. full ordering audit < llm_usage < organizations < auth.users",
      ok,
      "audit=" + idxAudit + " llm=" + idxLlm + " org=" + idxOrg + " users=" + idxUsers
    );
  }

  console.log("");
  console.log("[E4-CLEANUP] Results:");
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? "PASS" : "FAIL";
    console.log("  [" + mark + "] " + r.name + ": " + r.detail);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log("");
  console.log("[E4-CLEANUP] " + passed + "/" + results.length + " passed");

  if (!allPass) {
    console.log("[E4-CLEANUP] SOME TESTS FAILED");
    process.exit(1);
  }
  console.log("[E4-CLEANUP] All cleanup-ordering tests passed");
}

main().catch((err) => {
  console.error("[E4-CLEANUP] FATAL", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
