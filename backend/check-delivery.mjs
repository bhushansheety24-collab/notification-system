import 'dotenv/config';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

try {
  const result = await pool.query(
    `SELECT id, notification_id, channel, status
     FROM notification_deliveries
     WHERE notification_id = $1`,
    ['01a1a5ca-1e5a-718d-9572-42249797ff44'],
  );
  console.log(JSON.stringify(result.rows, null, 2));
} catch (error) {
  console.error('query failed:', error.code, error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}