import { Injectable, type LoggerService } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service.js';
import { LogLevel } from '../../config/env.enums.js';

type Severity = 'error' | 'warn' | 'log' | 'debug' | 'verbose';

const SEVERITY_RANK: Record<Severity, number> = {
  error: 0,
  warn: 1,
  log: 2,
  debug: 3,
  verbose: 4,
};

const LEVEL_THRESHOLD: Record<LogLevel, number> = {
  [LogLevel.Error]: 0,
  [LogLevel.Warn]: 1,
  [LogLevel.Info]: 2,
  [LogLevel.Debug]: 3,
  [LogLevel.Verbose]: 4,
};

/**
 * JSON structured logger.
 *
 * One line per event, machine-parseable, with a stable envelope:
 *   { timestamp, level, service, context?, event?, ...fields }
 *
 * Implements `LoggerService` so it can replace Nest's built-in logger via
 * `app.useLogger()` and also be injected where explicit logging is needed.
 */
@Injectable()
export class AppLogger implements LoggerService {
  private readonly threshold: number;
  private readonly serviceName: string;

  constructor(config: AppConfigService) {
    this.threshold = LEVEL_THRESHOLD[config.logLevel];
    this.serviceName = config.appName;
  }

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.write('log', message, optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.write('error', message, optionalParams);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.write('warn', message, optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.write('debug', message, optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.write('verbose', message, optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.write('error', message, optionalParams);
  }

  private write(
    severity: Severity,
    message: unknown,
    optionalParams: unknown[],
  ): void {
    if (SEVERITY_RANK[severity] > this.threshold) {
      return;
    }

    // Nest calls error(message, stack?, context?) and log(message, context?).
    // The stack is the multi-line string; the context is the plain label.
    const context = optionalParams
      .filter(
        (param): param is string =>
          typeof param === 'string' && !param.includes('\n'),
      )
      .pop();

    const stack = optionalParams.find(
      (param): param is string =>
        typeof param === 'string' && param.includes('\n'),
    );

    const payload = this.toPayload(message);

    const entry = {
      ...payload,
      timestamp: new Date().toISOString(),
      level: severity,
      service: this.serviceName,
      ...(context ? { context } : {}),
      ...(stack && !('stack' in payload) ? { stack } : {}),
    };

    process.stdout.write(`${JSON.stringify(entry)}\n`);
  }

  private toPayload(message: unknown): Record<string, unknown> {
    if (message instanceof Error) {
      return {
        event: 'exception',
        error: {
          name: message.name,
          message: message.message,
          stack: message.stack,
        },
      };
    }

    if (typeof message === 'object' && message !== null) {
      return message as Record<string, unknown>;
    }

    return { message: String(message) };
  }
}
