import { Client, Connection } from '@temporalio/client';

const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS || 'localhost:7233';

let client: Client | null = null;

export function getTemporalClient(): Client {
  if (!client) {
    const connection = Connection.lazy({ address: TEMPORAL_ADDRESS });
    client = new Client({ connection });
  }
  return client;
}

export async function closeTemporalClient(): Promise<void> {
  if (client) {
    await client.connection.close();
    client = null;
  }
}
