import { PoolClient } from 'pg';
import { withTenantContext } from '../transaction';

export interface RetrievedChunk {
  chunkId: string;
  productId: string;
  productName: string;
  section: string | null;
  text: string;
  sourceDocument: string;
  sourceUrl: string | null;
  similarity: number;
}

export interface InsertProductChunkInput {
  organizationId: string;
  productId: string;
  productName: string;
  section: string | null;
  chunkText: string;
  sourceDocument: string;
  sourceUrl: string | null;
  chunkIndex: number;
  embedding: number[];
  metadata?: unknown;
}

interface ProductChunkRow {
  id: string;
  product_id: string;
  product_name: string;
  section: string | null;
  chunk_text: string;
  source_document: string;
  source_url: string | null;
  chunk_index: number;
  similarity: string | number;
}

function embeddingToSql(embedding: number[]): string {
  return '[' + embedding.join(',') + ']';
}

function mapRetrievedChunk(row: ProductChunkRow): RetrievedChunk {
  const sim = typeof row.similarity === 'string' ? parseFloat(row.similarity) : row.similarity;
  return {
    chunkId: row.id,
    productId: row.product_id,
    productName: row.product_name,
    section: row.section,
    text: row.chunk_text,
    sourceDocument: row.source_document,
    sourceUrl: row.source_url,
    similarity: sim,
  };
}

/**
 * Insert a product chunk. Called only by the controlled ingestion CLI
 * running under dispatcher_role (BYPASSRLS). Uses ON CONFLICT DO NOTHING
 * so ingestion is idempotent on (product_id, chunk_index).
 */
export async function insertProductChunk(
  input: InsertProductChunkInput
): Promise<void> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    await client.query(
      `INSERT INTO app.product_chunks
         (product_id, product_name, section, chunk_text, source_document,
          source_url, chunk_index, embedding, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector, $9)
       ON CONFLICT (product_id, chunk_index) DO NOTHING`,
      [
        input.productId,
        input.productName,
        input.section,
        input.chunkText,
        input.sourceDocument,
        input.sourceUrl,
        input.chunkIndex,
        embeddingToSql(input.embedding),
        input.metadata ?? null,
      ]
    );
  });
}

/**
 * Cosine similarity search. Uses pgvector `<=>` (cosine distance).
 * similarity = 1 - distance. Deterministic ordering by ascending distance.
 * Limit is a bound parameter; no SQL interpolation.
 */
export async function searchProductChunks(
  embedding: number[],
  limit: number
): Promise<RetrievedChunk[]> {
  const bounded = Math.max(1, Math.min(Math.floor(limit), 20));
  const vectorLiteral = embeddingToSql(embedding);

  const result = await withTenantContext(
    '00000000-0000-0000-0000-000000000000',
    async (client: PoolClient) => {
      return client.query<ProductChunkRow>(
        `SELECT
           id,
           product_id,
           product_name,
           section,
           chunk_text,
           source_document,
           source_url,
           chunk_index,
           1 - (embedding <=> $1::vector) AS similarity
         FROM app.product_chunks
         WHERE embedding IS NOT NULL
         ORDER BY embedding <=> $1::vector ASC
         LIMIT $2`,
        [vectorLiteral, bounded]
      );
    }
  );

  return result.rows.map(mapRetrievedChunk);
}
