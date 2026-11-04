import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequestId } from '../../../common/decorators/request-id.decorator.js';
import { AdminAuthGuard } from '../../../common/guards/admin-auth.guard.js';
import { DeadLetterReplayGuard } from './dead-letter-replay.guard.js';
import { DeadLetterService } from './dead-letter.service.js';
import type {
  DeadLetterReplayResponse,
  DeadLetterResponse,
} from './dead-letter.types.js';
import { ListDeadLettersQueryDto } from './dto/list-dead-letters-query.dto.js';

@Controller('dead-letters')
@UseGuards(AdminAuthGuard)
export class DeadLettersController {
  constructor(private readonly deadLetters: DeadLetterService) {}

  /**
   * GET /api/v1/dead-letters?limit=20&cursor=<uuid>&channel=EMAIL&replayed=false
   */
  @Get()
  list(
    @Query() query: ListDeadLettersQueryDto,
  ): Promise<{
    data: DeadLetterResponse[];
    meta: {
      limit: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
  }> {
    return this.deadLetters.list(query);
  }

  /**
   * GET /api/v1/dead-letters/:id
   */
  @Get(':id')
  async getById(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<{ data: DeadLetterResponse }> {
    return { data: await this.deadLetters.getById(id) };
  }

  /**
   * POST /api/v1/dead-letters/:id/replay
   *
   * Requires `x-dlq-replay-token` when `DEAD_LETTER_REPLAY_TOKEN` is set.
   * Replay is idempotent at the delivery level: the stable BullMQ job id is
   * reused and a delivery that is no longer FAILED is rejected.
   */
  @Post(':id/replay')
  @UseGuards(DeadLetterReplayGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  async replay(
    @Param('id', new ParseUUIDPipe()) id: string,
    @RequestId() requestId: string,
  ): Promise<{
    data: DeadLetterReplayResponse;
    meta: { replayed: true };
  }> {
    return {
      data: await this.deadLetters.replay(id, requestId),
      meta: { replayed: true },
    };
  }
}
