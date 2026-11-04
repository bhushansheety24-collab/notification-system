import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from './configuration.js';
import { LogLevel, NodeEnvironment } from './env.enums.js';

/**
 * Typed facade over `ConfigService`.
 *
 * Modules depend on this service instead of the untyped `ConfigService`, so a
 * renamed or removed setting becomes a compile-time error.
 */
@Injectable()
export class AppConfigService {
  constructor(private readonly config: ConfigService<AppConfig, true>) {}

  get appName(): string {
    return this.config.get('app.name', { infer: true });
  }

  get version(): string {
    return this.config.get('app.version', { infer: true });
  }

  get environment(): NodeEnvironment {
    return this.config.get('app.environment', { infer: true });
  }

  get isProduction(): boolean {
    return this.environment === NodeEnvironment.Production;
  }

  get port(): number {
    return this.config.get('app.port', { infer: true });
  }

  get apiPrefix(): string {
    return this.config.get('app.apiPrefix', { infer: true });
  }

  get corsOrigins(): string[] {
    return this.config.get('app.corsOrigins', { infer: true });
  }

  get logLevel(): LogLevel {
    return this.config.get('logging.level', { infer: true });
  }

  get databaseUrl(): string {
    return this.config.get('database.url', { infer: true });
  }

  get databasePoolMax(): number {
    return this.config.get('database.poolMax', { infer: true });
  }

  get databaseConnectionTimeoutMs(): number {
    return this.config.get('database.connectionTimeoutMs', { infer: true });
  }

  get databaseIdleTimeoutMs(): number {
    return this.config.get('database.idleTimeoutMs', { infer: true });
  }

  get redisUrl(): string {
    return this.config.get('redis.url', { infer: true });
  }

  get redisKeyPrefix(): string {
    return this.config.get('redis.keyPrefix', { infer: true });
  }

  get redisConnectTimeoutMs(): number {
    return this.config.get('redis.connectTimeoutMs', { infer: true });
  }

  get notificationQueueName(): string {
    return this.config.get('queue.name', { infer: true });
  }

  get notificationWorkerConcurrency(): number {
    return this.config.get('queue.workerConcurrency', { infer: true });
  }

  get notificationJobAttempts(): number {
    return this.config.get('queue.jobAttempts', { infer: true });
  }

  get notificationJobBackoffMs(): number {
    return this.config.get('queue.jobBackoffMs', { infer: true });
  }

  get notificationJobBackoffJitter(): number {
    return this.config.get('queue.jobBackoffJitter', { infer: true });
  }

  get deadLetterQueueName(): string {
    return this.config.get('queue.deadLetterQueueName', { infer: true });
  }

  get deadLetterReplayToken(): string | undefined {
    return this.config.get('queue.deadLetterReplayToken', { infer: true });
  }

  get rateLimitEnabled(): boolean {
    return this.config.get('rateLimit.enabled', { infer: true });
  }

  get rateLimitWindowSeconds(): number {
    return this.config.get('rateLimit.windowSeconds', { infer: true });
  }

  get rateLimitUserMaxRequests(): number {
    return this.config.get('rateLimit.userMaxRequests', { infer: true });
  }

  get rateLimitChannelMaxRequests(): number {
    return this.config.get('rateLimit.channelMaxRequests', { infer: true });
  }

  get providerCircuitFailureThreshold(): number {
    return this.config.get('providerFailover.circuitFailureThreshold', {
      infer: true,
    });
  }

  get providerCircuitOpenMs(): number {
    return this.config.get('providerFailover.circuitOpenMs', { infer: true });
  }

  get adminApiToken(): string | undefined {
    return this.config.get('security.adminApiToken', { infer: true });
  }

  get resendApiKey(): string {
    return this.config.get('email.resendApiKey', { infer: true });
  }

  get emailFrom(): string {
    return this.config.get('email.emailFrom', { infer: true });
  }

  get resendFromEmail(): string | undefined {
    return this.config.get('email.resendFromEmail', { infer: true });
  }

  get twilioAccountSid(): string {
    return this.config.get('sms.twilioAccountSid', { infer: true });
  }

  get twilioAuthToken(): string {
    return this.config.get('sms.twilioAuthToken', { infer: true });
  }

  get twilioFromNumber(): string {
    return this.config.get('sms.twilioFromNumber', { infer: true });
  }

  get twilioPhoneNumber(): string | undefined {
    return this.config.get('sms.twilioPhoneNumber', { infer: true });
  }

  get firebaseServiceAccountPath(): string {
    return this.config.get('push.firebaseServiceAccountPath', { infer: true });
  }

  get firebaseProjectId(): string | undefined {
    return this.config.get('push.firebaseProjectId', { infer: true });
  }

  get firebaseClientEmail(): string | undefined {
    return this.config.get('push.firebaseClientEmail', { infer: true });
  }

  get firebasePrivateKey(): string | undefined {
    return this.config.get('push.firebasePrivateKey', { infer: true });
  }

  get resendApiUrl(): string {
    return this.config.get('email.resendApiUrl', { infer: true });
  }
}
