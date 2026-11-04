const baseUrl = process.env.NOTIFYX_API_URL ?? 'http://localhost:3000/api/v1';
const requests = Number.parseInt(process.env.LOAD_TEST_REQUESTS ?? '100', 10);
const concurrency = Number.parseInt(process.env.LOAD_TEST_CONCURRENCY ?? '10', 10);
const userId = process.env.LOAD_TEST_USER_ID ?? '11111111-1111-4111-8111-111111111111';

let completed = 0;
let failed = 0;
const startedAt = Date.now();

async function sendOne(index) {
  const response = await fetch(`${baseUrl}/notifications`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(process.env.ADMIN_API_TOKEN
        ? { Authorization: `Bearer ${process.env.ADMIN_API_TOKEN}` }
        : {}),
    },
    body: JSON.stringify({
      userId,
      eventType: 'LOAD_TEST',
      channels: ['EMAIL'],
      priority: 'NORMAL',
      idempotencyKey: `load-${index}-${Math.random().toString(36).slice(2)}`,
      payload: { index },
    }),
  });

  if (response.ok) {
    completed += 1;
  } else {
    failed += 1;
  }
}

const queue = Array.from({ length: requests }, (_, index) => index);
const workers = Array.from({ length: concurrency }, async () => {
  while (queue.length > 0) {
    const index = queue.shift();
    if (index === undefined) {
      return;
    }

    try {
      await sendOne(index);
    } catch {
      failed += 1;
    }
  }
});

await Promise.all(workers);

const durationMs = Date.now() - startedAt;
console.log(JSON.stringify({
  requests,
  concurrency,
  completed,
  failed,
  durationMs,
  requestsPerSecond: Number((requests / (durationMs / 1000)).toFixed(2)),
}, null, 2));