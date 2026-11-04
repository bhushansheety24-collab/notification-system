import { LogLevel, NodeEnvironment } from './env.enums.js';

/**
 * Strongly typed shape of the application configuration.
 *
 * Values are derived from the validated environment, so consumers never read
 * `process.env` directly.
 */
export interface AppConfig {
  app: {
    name: string;
    version: string;
    environment: NodeEnvironment;
    port: number;
    apiPrefix: string;
    corsOrigins: string[];
  };
  logging: {
    level: LogLevel;
  };
  database: {
    url: string;
    poolMax: number;
    connectionTimeoutMs: number;
    idleTimeoutMs: number;
  };
  redis: {
    url: string;
    keyPrefix: string;
    connectTimeoutMs: number;
  };
  queue: {
    name: string;
    workerConcurrency: number;
    jobAttempts: number;
    jobBackoffMs: number;
    jobBackoffJitter: number;
    deadLetterQueueName: string;
    deadLetterReplayToken?: string;
  };
  rateLimit: {
    enabled: boolean;
    windowSeconds: number;
    userMaxRequests: number;
    channelMaxRequests: number;
  };
  providerFailover: {
    circuitFailureThreshold: number;
    circuitOpenMs: number;
  };
  security: {
    adminApiToken?: string;
  };
  email: {
    resendApiKey: string;
    emailFrom: string;
    resendFromEmail?: string;
    resendApiUrl: string;
  };
  sms: {
    twilioAccountSid: string;
    twilioAuthToken: string;
    twilioFromNumber: string;
    twilioPhoneNumber?: string;
  };
  push: {
    firebaseServiceAccountPath: string;
    firebaseProjectId?: string;
    firebaseClientEmail?: string;
    firebasePrivateKey?: string;
  };
}

function parseCorsOrigins(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }

  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

export function configuration(): AppConfig {
  return {
    app: {
      name: process.env.APP_NAME ?? 'notifyx-api',
      version: process.env.APP_VERSION ?? '0.0.0',
      environment:
        (process.env.NODE_ENV as NodeEnvironment | undefined) ??
        NodeEnvironment.Development,
      port: Number.parseInt(process.env.PORT ?? '3000', 10),
      apiPrefix: process.env.API_PREFIX ?? 'api/v1',
      corsOrigins: parseCorsOrigins(process.env.CORS_ORIGINS),
    },
    logging: {
      level: (process.env.LOG_LEVEL as LogLevel | undefined) ?? LogLevel.Info,
    },
    database: {
      url: process.env.DATABASE_URL ?? '',
      poolMax: Number.parseInt(process.env.DATABASE_POOL_MAX ?? '5', 10),
      connectionTimeoutMs: Number.parseInt(
        process.env.DATABASE_CONNECTION_TIMEOUT_MS ?? '30000',
        10,
      ),
      idleTimeoutMs: Number.parseInt(
        process.env.DATABASE_IDLE_TIMEOUT_MS ?? '30000',
        10,
      ),
    },
    redis: {
      url: process.env.REDIS_URL ?? '',
      keyPrefix: process.env.REDIS_KEY_PREFIX ?? 'notifyx',
      connectTimeoutMs: Number.parseInt(
        process.env.REDIS_CONNECT_TIMEOUT_MS ?? '5000',
        10,
      ),
    },
    queue: {
      name: process.env.NOTIFICATION_QUEUE_NAME ?? 'notifications',
      workerConcurrency: Number.parseInt(
        process.env.NOTIFICATION_WORKER_CONCURRENCY ?? '5',
        10,
      ),
      jobAttempts: Number.parseInt(
        process.env.NOTIFICATION_JOB_ATTEMPTS ?? '5',
        10,
      ),
      jobBackoffMs: Number.parseInt(
        process.env.NOTIFICATION_JOB_BACKOFF_MS ?? '1000',
        10,
      ),
      jobBackoffJitter: Number.parseFloat(
        process.env.NOTIFICATION_JOB_BACKOFF_JITTER ?? '0.2',
      ),
      deadLetterQueueName:
        process.env.DEAD_LETTER_QUEUE_NAME ?? 'notifications-dlq',
      deadLetterReplayToken: process.env.DEAD_LETTER_REPLAY_TOKEN,
    },
    rateLimit: {
      enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
      windowSeconds: Number.parseInt(
        process.env.RATE_LIMIT_WINDOW_SECONDS ?? '60',
        10,
      ),
      userMaxRequests: Number.parseInt(
        process.env.RATE_LIMIT_USER_MAX_REQUESTS ?? '100',
        10,
      ),
      channelMaxRequests: Number.parseInt(
        process.env.RATE_LIMIT_CHANNEL_MAX_REQUESTS ?? '1000',
        10,
      ),
    },
    providerFailover: {
      circuitFailureThreshold: Number.parseInt(
        process.env.PROVIDER_CIRCUIT_FAILURE_THRESHOLD ?? '5',
        10,
      ),
      circuitOpenMs: Number.parseInt(
        process.env.PROVIDER_CIRCUIT_OPEN_MS ?? '30000',
        10,
      ),
    },
    security: {
      adminApiToken: process.env.ADMIN_API_TOKEN,
    },
    email: {
      resendApiKey: process.env.RESEND_API_KEY ?? '',
      emailFrom: process.env.EMAIL_FROM ?? process.env.RESEND_FROM_EMAIL ?? '',
      resendFromEmail: process.env.RESEND_FROM_EMAIL,
      resendApiUrl:
        process.env.RESEND_API_URL ?? 'https://api.resend.com/emails',
    },
    sms: {
      twilioAccountSid: process.env.TWILIO_ACCOUNT_SID ?? '',
      twilioAuthToken: process.env.TWILIO_AUTH_TOKEN ?? '',
      twilioFromNumber: process.env.TWILIO_FROM_NUMBER ?? '',
      twilioPhoneNumber: process.env.TWILIO_PHONE_NUMBER,
    },
    push: {
      firebaseServiceAccountPath:
        process.env.FIREBASE_SERVICE_ACCOUNT_PATH ??
        'firebase/service-account.json',
      firebaseProjectId: process.env.FIREBASE_PROJECT_ID,
      firebaseClientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      firebasePrivateKey: process.env.FIREBASE_PRIVATE_KEY,
    },
  };
}
