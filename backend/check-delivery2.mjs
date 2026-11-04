import 'dotenv/config';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

try {
  const result = await pool.query(
    `SELECT id, notification_id, channel, status
     FROM notification_deliveries
     WHERE id = $1`,
    ['01a1a5d3-dc69-754a-ba00-1ad24d377f98'],
  );
  console.log('rows:', result.rowCount);
  console.log(JSON.stringify(result.rows, null, 2));
} catch (error) {
  console.error('query failed:', error.code, error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}