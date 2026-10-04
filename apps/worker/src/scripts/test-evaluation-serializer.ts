/**
 * E1 — Offline regression tests for the deterministic artifact serializer.
 *
 * Pure. No network, no DB, no Temporal, no LLM, no filesystem, no clock.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-evaluation-serializer.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import { serializeRunArtifact } from '@agentic/ai';
import type { RunArtifact } from '@agentic/ai';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

function makeSource(sourceId: string, text: string = 'source text'): any {
  return {
    sourceId,
    source: {
      url: `https://example.com/${sourceId}`,
      finalUrl: `https://example.com/${sourceId}`,
      title: `Source ${sourceId}`,
      text,
      httpStatus: 200,
      contentHash: `h-${sourceId}`,
      retrievedAt: '2026-01-01T00:00:00.000Z',
    },
  };
}

function makeClaim(id: string, text: string, sourceIds: string[]): any {
  return { id, text, sourceIds };
}

function baseArtifact(): RunArtifact {
  return {
    input: { companyName: 'Stripe' },
    terminalStatus: 'COMPLETED',
    brief: { sections: [{ claimIds: ['c1'] }] } as any,
    claims: [
      makeClaim('c1', 'Stripe provides payment infrastructure.', ['s1']),
    ],
    sources: [
      makeSource(
        's1',
        'Stripe provides payment infrastructure to businesses.'
      ),
    ],
    verification: {
      passed: true,
      claimVerifications: [
        { claimId: 'c1', status: 'SUPPORTED', rationale: 'source says so' },
      ],
    } as any,
  } as RunArtifact;
}

async function main(): Promise<void> {
  console.log('[E1] Artifact serializer tests');

  {
    const out = serializeRunArtifact(baseArtifact());
    record(
      '1. valid RunArtifact serializes',
      typeof out === 'string' && out.length > 0,
      `len=${out.length}`
    );
  }

  {
    const a: any = {};
    a.z = 1;
    a.a = 2;
    a.m = 3;
    const b: any = {};
    b.a = 2;
    b.m = 3;
    b.z = 1;
    const artifactA = { input: a, terminalStatus: 'COMPLETED' } as RunArtifact;
    const artifactB = { input: b, terminalStatus: 'COMPLETED' } as RunArtifact;
    const outA = serializeRunArtifact(artifactA);
    const outB = serializeRunArtifact(artifactB);
    record(
      '2. key insertion order does not affect output',
      outA === outB,
      outA === outB ? 'identical' : `a=${outA} b=${outB}`
    );
  }

  {
    const artifact = baseArtifact();
    const a = serializeRunArtifact(artifact);
    const b = serializeRunArtifact(artifact);
    record(
      '3. repeated serialization identical',
      a === b,
      a === b ? 'identical' : 'diverged'
    );
  }

  {
    const a: any = { outer: { z: 1, a: 2 } };
    const b: any = { outer: { a: 2, z: 1 } };
    const artifactA = { input: a, terminalStatus: 'COMPLETED' } as RunArtifact;
    const artifactB = { input: b, terminalStatus: 'COMPLETED' } as RunArtifact;
    const outA = serializeRunArtifact(artifactA);
    const outB = serializeRunArtifact(artifactB);
    const ok =
      outA === outB &&
      outA.indexOf('"a":2') >= 0 &&
      outA.indexOf('"a":2') < outA.indexOf('"z":1');
    record(
      '4. nested keys canonicalized recursively',
      ok,
      ok ? `sorted: ${outA}` : `a=${outA} b=${outB}`
    );
  }

  {
    const artifact = {
      input: {},
      terminalStatus: 'COMPLETED',
      claims: [
        makeClaim('c3', 'third', ['s1']),
        makeClaim('c1', 'first', ['s1']),
        makeClaim('c2', 'second', ['s1']),
      ],
    } as RunArtifact;
    const out = serializeRunArtifact(artifact);
    const i3 = out.indexOf('"c3"');
    const i1 = out.indexOf('"c1"');
    const i2 = out.indexOf('"c2"');
    const ok = i3 >= 0 && i1 > i3 && i2 > i1;
    record('5. array order preserved', ok, `indices c3=${i3} c1=${i1} c2=${i2}`);
  }

  {
    const artifact = {
      input: { x: null },
      terminalStatus: 'COMPLETED',
    } as RunArtifact;
    const out = serializeRunArtifact(artifact);
    record('6. null preserved', out.indexOf('"x":null') >= 0, out);
  }

  {
    const artifact = {
      input: { x: undefined, y: 1 },
      terminalStatus: 'COMPLETED',
    } as RunArtifact;
    const out = serializeRunArtifact(artifact);
    const parsed = JSON.parse(out);
    const ok =
      !Object.prototype.hasOwnProperty.call(parsed.input, 'x') &&
      parsed.input.y === 1;
    record('7. undefined object properties omitted', ok, out);
  }

  {
    const artifact = {
      input: {},
      terminalStatus: 'COMPLETED',
      password: 'secret1',
      token: 'secret2',
      api_key: 'secret3',
      authorization: 'Bearer secret4',
    } as any as RunArtifact;
    const out = serializeRunArtifact(artifact);
    const leaked =
      out.indexOf('secret1') >= 0 ||
      out.indexOf('secret2') >= 0 ||
      out.indexOf('secret3') >= 0 ||
      out.indexOf('secret4') >= 0;
    const redactedAll =
      out.indexOf('"password":"[REDACTED]"') >= 0 &&
      out.indexOf('"token":"[REDACTED]"') >= 0 &&
      out.indexOf('"api_key":"[REDACTED]"') >= 0 &&
      out.indexOf('"authorization":"[REDACTED]"') >= 0;
    record('8. top-level sensitive keys redacted', !leaked && redactedAll, out);
  }

  {
    const artifact = {
      input: { metadata: { nested: { token: 'secret' } } },
      terminalStatus: 'COMPLETED',
    } as RunArtifact;
    const out = serializeRunArtifact(artifact);
    const ok = out.indexOf('"[REDACTED]"') >= 0 && out.indexOf('"secret"') < 0;
    record('9. nested sensitive keys redacted', ok, out);
  }

  {
    const artifact = {
      input: { nested: { a: 1, b: 'two' } },
      terminalStatus: 'COMPLETED',
    } as RunArtifact;
    const out = serializeRunArtifact(artifact);
    const parsed = JSON.parse(out);
    const ok =
      parsed.input.nested &&
      parsed.input.nested.a === 1 &&
      parsed.input.nested.b === 'two' &&
      out.indexOf('"[object]"') < 0 &&
      out.indexOf('"[array]"') < 0;
    record('10. non-sensitive nested objects preserved', ok, out);
  }

  {
    const longText = 'a'.repeat(1000);
    const artifact = {
      input: { long: longText },
      terminalStatus: 'COMPLETED',
    } as RunArtifact;
    const out = serializeRunArtifact(artifact);
    const parsed = JSON.parse(out);
    const ok =
      parsed.input.long === longText && parsed.input.long.length === 1000;
    record(
      '11. long text not truncated',
      ok,
      `len=${parsed.input.long ? parsed.input.long.length : 'n/a'}`
    );
  }

  {
    const artifact = baseArtifact();
    const snapshot = JSON.stringify(artifact);
    serializeRunArtifact(artifact);
    const after = JSON.stringify(artifact);
    record(
      '12. serializer does not mutate input',
      snapshot === after,
      snapshot === after ? 'unchanged' : 'mutated'
    );
  }

  {
    const artifact = baseArtifact();
    const out = serializeRunArtifact(artifact);
    const ok =
      out.indexOf('serializedAt') < 0 &&
      out.indexOf('generatedAt') < 0 &&
      out.indexOf('serialized_at') < 0;
    record('13. no timestamp injected', ok, out.slice(0, 140));
  }

  {
    const out = serializeRunArtifact(baseArtifact());
    const parsed = JSON.parse(out);
    const ok =
      parsed.terminalStatus === 'COMPLETED' &&
      Array.isArray(parsed.claims) &&
      Array.isArray(parsed.sources) &&
      !!parsed.verification &&
      !!parsed.brief;
    record(
      '14. complete RunArtifact fixture serializes',
      ok,
      `keys=${Object.keys(parsed).sort().join(',')}`
    );
  }

  {
    const out = serializeRunArtifact(baseArtifact());
    let ok = false;
    let err = '';
    try {
      JSON.parse(out);
      ok = true;
    } catch (e) {
      err = (e as Error).message;
    }
    record('15. output is valid JSON', ok, ok ? 'parsed' : err);
  }

  {
    const artifact = {
      input: { token: 'secret', keep: 'this-value' },
      terminalStatus: 'COMPLETED',
    } as RunArtifact;
    const out = serializeRunArtifact(artifact);
    const parsed = JSON.parse(out);
    const ok =
      parsed.input.token === '[REDACTED]' && parsed.input.keep === 'this-value';
    record('16. redaction preserves unrelated fields', ok, out);
  }

  console.log('');
  console.log('[E1] Results:');
  let allPass = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${r.name}: ${r.detail}`);
    if (r.pass) passed++;
    else allPass = false;
  }
  console.log('');
  console.log(`[E1] ${passed}/${results.length} passed`);

  if (!allPass) {
    console.log('[E1] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[E1] All serializer tests passed');
}

main().catch((err) => {
  console.error('[E1] FATAL', err);
  process.exit(1);
});
