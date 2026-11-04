import { Controller, Get } from '@nestjs/common';
import { RequestId } from '../../common/decorators/request-id.decorator.js';
import { HealthService } from './health.service.js';
import type { HealthResponse } from './health.types.js';

@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  /**
   * GET /api/v1/health
   */
  @Get()
  check(@RequestId() requestId: string): HealthResponse {
    return this.healthService.check(requestId);
  }

  /**
   * GET /api/v1/health/ready
   */
  @Get('ready')
  async ready(@RequestId() requestId: string): Promise<HealthResponse> {
    return this.healthService.ready(requestId);
  }
}
