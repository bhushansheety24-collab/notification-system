import 'dotenv/config';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

try {
  const result = await pool.query(
    `INSERT INTO users (id, name, email, phone, created_at, updated_at)
     VALUES ($1, $2, $3, $4, NOW(), NOW())
     ON CONFLICT (id) DO NOTHING`,
    ['11111111-1111-4111-8111-111111111111', 'Test User', 'test@example.com', '+15555550006'],
  );
  console.log('inserted rows:', result.rowCount);
} catch (error) {
  console.error('insert failed:', error.code, error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}