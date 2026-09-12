import { Client, Connection } from '@temporalio/client';

let client: Client | null = null;

export function getTemporalClient(): Client {
  if (!client) {
    const address = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
    const connection = Connection.lazy({ address });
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
