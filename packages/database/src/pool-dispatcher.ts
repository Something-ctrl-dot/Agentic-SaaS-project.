import { Pool } from 'pg';

const dispatcherPool = new Pool({
  connectionString: process.env.DATABASE_URL_DISPATCHER,
});

export default dispatcherPool;
