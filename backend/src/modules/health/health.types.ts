/**
 * Result of an individual dependency check. Additional checks (database,
 * Redis, provider APIs) will be added in later phases.
 */
export type HealthStatus = 'up' | 'down';

export interface HealthResponse {
  status: 'ok' | 'degraded' | 'down';
  service: string;
  version: string;
  environment: string;
  uptimeSeconds: number;
  timestamp: string;
  requestId: string;
  checks: Record<string, HealthStatus>;
}
