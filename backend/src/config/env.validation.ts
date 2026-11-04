import { plainToInstance, Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  MinLength,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  validateSync,
} from 'class-validator';
import { LogLevel, NodeEnvironment } from './env.enums.js';

/**
 * Declarative schema for every environment variable the service reads.
 *
 * Validation happens once at boot. If a variable is missing or malformed the
 * process fails fast with a readable message instead of failing later at
 * request time.
 */
export class EnvironmentVariables {
  @IsEnum(NodeEnvironment)
  NODE_ENV: NodeEnvironment = NodeEnvironment.Development;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(65_535)
  PORT: number = 3000;

  @IsString()
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/, {
    message: 'API_PREFIX must be a URL path segment such as "api/v1"',
  })
  API_PREFIX: string = 'api/v1';

  @IsString()
  APP_NAME: string = 'notifyx-api';

  @IsString()
  APP_VERSION: string = '0.0.0';

  @IsEnum(LogLevel)
  LOG_LEVEL: LogLevel = LogLevel.Info;

  @IsOptional()
  @IsString()
  CORS_ORIGINS?: string;

  // -------------------------------------------------------------------------
  // PostgreSQL
  // -------------------------------------------------------------------------

  @IsString()
  @Matches(/^postgres(ql)?:\/\//, {
    message: 'DATABASE_URL must be a PostgreSQL connection string',
  })
  DATABASE_URL: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  DATABASE_POOL_MAX: number = 5;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(300_000)
  DATABASE_CONNECTION_TIMEOUT_MS: number = 30_000;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(300_000)
  DATABASE_IDLE_TIMEOUT_MS: number = 30_000;

  // -------------------------------------------------------------------------
  // Redis / BullMQ
  // -------------------------------------------------------------------------

  @IsString()
  @Matches(/^rediss?:\/\//, {
    message: 'REDIS_URL must be a redis:// or rediss:// connection string',
  })
  REDIS_URL: string;

  @IsString()
  @Matches(/^[a-zA-Z0-9:_-]+$/, {
    message:
      'REDIS_KEY_PREFIX may contain letters, numbers, ":", "_" and "-"',
  })
  REDIS_KEY_PREFIX: string = 'notifyx';

  @Type(() => Number)
  @IsInt()
  @Min(100)
  @Max(60_000)
  REDIS_CONNECT_TIMEOUT_MS: number = 5_000;

  @IsString()
  @Matches(/^[a-zA-Z0-9_-]+$/, {
    message:
      'NOTIFICATION_QUEUE_NAME may contain letters, numbers, "_" and "-"',
  })
  NOTIFICATION_QUEUE_NAME: string = 'notifications';

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  NOTIFICATION_WORKER_CONCURRENCY: number = 5;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  NOTIFICATION_JOB_ATTEMPTS: number = 5;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(300_000)
  NOTIFICATION_JOB_BACKOFF_MS: number = 1_000;

  /**
   * BullMQ applies jitter as a percentage of the calculated backoff (0–1).
   * Jitter spreads retries after a provider incident so they do not stampede
   * the provider again at the same instant.
   */
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(1)
  NOTIFICATION_JOB_BACKOFF_JITTER: number = 0.2;

  @IsString()
  @Matches(/^[a-zA-Z0-9_-]+$/, {
    message:
      'DEAD_LETTER_QUEUE_NAME may contain letters, numbers, "_" and "-"',
  })
  DEAD_LETTER_QUEUE_NAME: string = 'notifications-dlq';

  /**
   * Optional bearer-style token for the replay endpoint. When unset, the
   * endpoint is open (suitable for local development only). Production
   * deployments should set it and send `x-dlq-replay-token`.
   */
  @IsOptional()
  @IsString()
  DEAD_LETTER_REPLAY_TOKEN?: string;

  // -------------------------------------------------------------------------
  // Rate limiting (Redis)
  // -------------------------------------------------------------------------

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(86_400)
  RATE_LIMIT_WINDOW_SECONDS: number = 60;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  RATE_LIMIT_USER_MAX_REQUESTS: number = 100;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  RATE_LIMIT_CHANNEL_MAX_REQUESTS: number = 1000;

  @IsOptional()
  @IsString()
  @Matches(/^(true|false)$/i)
  RATE_LIMIT_ENABLED?: string;

  @IsOptional()
  @IsString()
  @MinLength(16)
  ADMIN_API_TOKEN?: string;

  // -------------------------------------------------------------------------
  // Provider failover
  // -------------------------------------------------------------------------

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  PROVIDER_CIRCUIT_FAILURE_THRESHOLD: number = 5;

  @Type(() => Number)
  @IsInt()
  @Min(1_000)
  @Max(300_000)
  PROVIDER_CIRCUIT_OPEN_MS: number = 30_000;

  // -------------------------------------------------------------------------
  // Email (Resend)
  // -------------------------------------------------------------------------

  @IsString()
  @IsNotEmpty()
  RESEND_API_KEY: string;

  @IsString()
  @IsNotEmpty()
  EMAIL_FROM: string;

  @IsOptional()
  @IsString()
  RESEND_FROM_EMAIL?: string;

  @IsOptional()
  @IsString()
  @Matches(/^https?:\/\//, {
    message: 'RESEND_API_URL must be an http:// or https:// URL',
  })
  RESEND_API_URL?: string;

  // -------------------------------------------------------------------------
  // SMS (Twilio)
  // -------------------------------------------------------------------------

  @IsString()
  @IsNotEmpty()
  TWILIO_ACCOUNT_SID: string;

  @IsString()
  @IsNotEmpty()
  TWILIO_AUTH_TOKEN: string;

  @IsString()
  @IsNotEmpty()
  TWILIO_FROM_NUMBER: string;

  @IsOptional()
  @IsString()
  TWILIO_PHONE_NUMBER?: string;

  // -------------------------------------------------------------------------
  // Push (Firebase Cloud Messaging)
  // -------------------------------------------------------------------------

  @IsOptional()
  @IsString()
  FIREBASE_SERVICE_ACCOUNT_PATH?: string;

  @IsOptional()
  @IsString()
  FIREBASE_PROJECT_ID?: string;

  @IsOptional()
  @IsString()
  FIREBASE_CLIENT_EMAIL?: string;

  @IsOptional()
  @IsString()
  FIREBASE_PRIVATE_KEY?: string;
}

/**
 * `@nestjs/config` validator hook.
 *
 * Extra variables (system or CI-provided) are ignored so the schema only
 * governs the keys we actually own.
 */
export function validateEnvironment(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: false,
    excludeExtraneousValues: false,
  });

  const errors = validateSync(validated, {
    skipMissingProperties: false,
    whitelist: true,
  });

  if (errors.length > 0) {
    const details = errors
      .map((error) => Object.values(error.constraints ?? {}).join(', '))
      .join('; ');

    throw new Error(`Invalid environment configuration: ${details}`);
  }

  return validated;
}
