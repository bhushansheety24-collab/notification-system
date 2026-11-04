import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { RequestId } from '../../common/decorators/request-id.decorator.js';
import { AdminAuthGuard } from '../../common/guards/admin-auth.guard.js';
import { CreateNotificationDto } from './dto/create-notification.dto.js';
import { ListAttemptsQueryDto } from './dto/list-attempts-query.dto.js';
import { ListNotificationsQueryDto } from './dto/list-notifications-query.dto.js';
import { RetryNotificationDto } from './dto/retry-notification.dto.js';
import { RateLimitGuard } from './rate-limit.guard.js';
import { NotificationsService } from './notifications.service.js';
import type {
  CreateNotificationResponse,
  NotificationAttemptResponse,
  NotificationResponse,
  PaginatedResponse,
  RetryNotificationResponse,
} from './notifications.types.js';

@Controller('notifications')
@UseGuards(AdminAuthGuard)
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  /**
   * POST /api/v1/notifications
   *
   * 202 for a newly accepted notification, 200 when the idempotency key
   * replays an existing notification.
   */
  @Post()
  @UseGuards(RateLimitGuard)
  async create(
    @Body() dto: CreateNotificationDto,
    @Headers('idempotency-key') idempotencyKeyHeader: string | undefined,
    @RequestId() requestId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CreateNotificationResponse> {
    const result = await this.notificationsService.create(
      dto,
      requestId,
      idempotencyKeyHeader,
    );

    response.status(
      result.duplicate ? HttpStatus.OK : HttpStatus.ACCEPTED,
    );

    return {
      data: result.notification,
      meta: { duplicate: result.duplicate },
    };
  }

  /**
   * GET /api/v1/notifications?limit=20&cursor=<uuid>&status=FAILED
   */
  @Get()
  list(
    @Query() query: ListNotificationsQueryDto,
  ): Promise<PaginatedResponse<NotificationResponse>> {
    return this.notificationsService.list(query);
  }

  /**
   * GET /api/v1/notifications/:id/attempts?limit=20&cursor=<uuid>
   */
  @Get(':id/attempts')
  listAttempts(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: ListAttemptsQueryDto,
  ): Promise<PaginatedResponse<NotificationAttemptResponse>> {
    return this.notificationsService.listAttempts(id, query);
  }

  /**
   * GET /api/v1/notifications/:id
   */
  @Get(':id')
  async getById(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ data: NotificationResponse }> {
    return { data: await this.notificationsService.getById(id) };
  }

  /**
   * POST /api/v1/notifications/:id/retry
   *
   * Re-activates the existing BullMQ job for each failed delivery and moves
   * those deliveries back to `QUEUED`. Duplicate retry calls reuse the stable
   * job id and cannot create a second job.
   */
  @Post(':id/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  async retry(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: RetryNotificationDto,
    @RequestId() requestId: string,
  ): Promise<RetryNotificationResponse> {
    const result = await this.notificationsService.retry(
      id,
      dto,
      requestId,
    );

    return {
      data: result.notification,
      meta: { retriedChannels: result.retriedChannels },
    };
  }
}
