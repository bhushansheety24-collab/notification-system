import { spawn } from 'node:child_process';

const children = [];

function stopChildren() {
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore cleanup errors.
    }
  }
}

process.on('SIGINT', () => {
  stopChildren();
  process.exit(0);
});

process.on('SIGTERM', () => {
  stopChildren();
  process.exit(0);
});

const compose = spawn('docker', ['compose', 'up', '-d', 'redis'], {
  stdio: 'inherit',
  shell: true,
});

compose.on('exit', (code) => {
  if (code !== 0) {
    console.error(`docker compose exited with code ${code}`);
    process.exit(code ?? 1);
  }

  const api = spawn('npm', ['run', 'start:dev'], {
    stdio: 'inherit',
    shell: true,
  });

  const worker = spawn('npm', ['run', 'start:worker:dev'], {
    stdio: 'inherit',
    shell: true,
  });

  children.push(api, worker);

  const onChildExit = (name, code) => {
    console.error(`${name} exited with code ${code ?? 0}`);
    stopChildren();
    process.exit(code ?? 1);
  };

  api.on('exit', (code) => onChildExit('API', code));
  worker.on('exit', (code) => onChildExit('worker', code));
});

compose.on('error', (error) => {
  console.error('Failed to start Redis with Docker Compose:', error.message);
  process.exit(1);
});
