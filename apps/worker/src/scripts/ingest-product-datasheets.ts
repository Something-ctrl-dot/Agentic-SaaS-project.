/**
 * V2-D: deterministic synthetic product-datasheet ingestion.
 *
 * Reads markdown files from packages/ai/src/data/product-datasheets/,
 * parses minimal frontmatter and section headers, chunks per section
 * using the frozen `chunkSourceText` helper, embeds each chunk via the
 * local Ollama embedding provider, and inserts into app.product_chunks.
 *
 * Idempotent: UNIQUE (product_id, chunk_index) + ON CONFLICT DO NOTHING.
 * Re-running this script on unchanged files has no effect.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/ingest-product-datasheets.ts
 *
 * Requires:
 *   - Postgres with migration 011 applied
 *   - Ollama running locally with the configured embedding model pulled
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  chunkSourceText,
} from '../workflows/researchCompanyHelpers';
import {
  insertProductChunk,
  pool,
} from '@agentic/database';
import { getEmbeddingProvider } from '../ai/retrieval';

const NIL_ORG = '00000000-0000-0000-0000-000000000000';

interface ParsedDoc {
  productId: string;
  productName: string;
  sourceDocument: string;
  sections: Array<{ section: string; text: string }>;
}

function parseFrontmatter(raw: string): {
  front: Record<string, string>;
  body: string;
} {
  const lines = raw.split('\n');
  if (lines[0] !== '---') return { front: {}, body: raw };
  const front: Record<string, string> = {};
  let i = 1;
  for (; i < lines.length; i++) {
    if (lines[i] === '---') break;
    const m = lines[i].match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
    if (m) front[m[1]] = m[2].trim();
  }
  return { front, body: lines.slice(i + 1).join('\n') };
}

function parseSections(body: string): Array<{ section: string; text: string }> {
  const sections: Array<{ section: string; text: string }> = [];
  const parts = body.split(/\n(?=##\s+)/);
  for (const part of parts) {
    const m = part.match(/^##\s+(.+?)\n([\s\S]*)$/);
    if (m) {
      sections.push({ section: m[1].trim(), text: m[2].trim() });
    } else if (part.trim().length > 0) {
      sections.push({ section: 'body', text: part.trim() });
    }
  }
  return sections;
}

function parseDoc(filePath: string): ParsedDoc {
  const raw = fs.readFileSync(filePath, 'utf8');
  const { front, body } = parseFrontmatter(raw);
  const productId = front.product_id;
  const productName = front.product_name;
  const sourceDocument = front.source_document || path.basename(filePath);
  if (!productId || !productName) {
    throw new Error('missing frontmatter in ' + filePath);
  }
  return {
    productId,
    productName,
    sourceDocument,
    sections: parseSections(body),
  };
}

async function main(): Promise<void> {
  const dataDir = path.resolve(
    __dirname, '..', '..', '..', '..',
    'packages', 'ai', 'src', 'data', 'product-datasheets'
  );
  if (!fs.existsSync(dataDir)) {
    throw new Error('datasheets dir not found: ' + dataDir);
  }

  const files = fs.readdirSync(dataDir).filter((f) => f.endsWith('.md')).sort();
  const provider = getEmbeddingProvider();

  let totalChunks = 0;
  for (const file of files) {
    const doc = parseDoc(path.join(dataDir, file));
    let chunkIndex = 0;
    for (const sec of doc.sections) {
      const chunks = chunkSourceText(sec.text, 1200, 200);
      for (const text of chunks) {
        const embedding = await provider.embed(text);
        await insertProductChunk({
          organizationId: NIL_ORG,
          productId: doc.productId,
          productName: doc.productName,
          section: sec.section,
          chunkText: text,
          sourceDocument: doc.sourceDocument,
          sourceUrl: null,
          chunkIndex,
          embedding,
          metadata: { synthetic: true },
        });
        chunkIndex++;
        totalChunks++;
      }
    }
    console.log('[ingest] ' + doc.productId + ' -> ' + chunkIndex + ' chunks');
  }

  console.log('[ingest] total chunks processed: ' + totalChunks);
  await pool.query('ANALYZE app.product_chunks');
  console.log('[ingest] ANALYZE complete');
  await pool.end();
}

main().catch((err) => {
  console.error('[ingest] FATAL', err);
  process.exit(1);
});
