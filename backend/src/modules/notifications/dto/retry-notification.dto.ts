import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsOptional,
} from 'class-validator';
import { NotificationChannel } from '../notifications.enums.js';

export class RetryNotificationDto {
  /**
   * Optional subset of channels to retry. When omitted, every delivery is
   * targeted and the request is rejected unless all of them are FAILED.
   */
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsEnum(NotificationChannel, { each: true })
  channels?: NotificationChannel[];
}
