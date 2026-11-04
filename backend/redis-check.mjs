import 'dotenv/config';
import { Redis } from 'ioredis';

const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1 });
try {
  const keys = await redis.keys('notifyx:*');
  console.log('keys:', keys);
  for (const key of keys) {
    const type = await redis.type(key);
    console.log(key, type);
  }
} catch (error) {
  console.error('redis check failed:', error.code, error.message);
} finally {
  await redis.quit();
}