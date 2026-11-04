import { Global, Module } from '@nestjs/common';
import { AppLogger } from './app.logger.js';

/**
 * Makes the structured logger injectable across the application.
 */
@Global()
@Module({
  providers: [AppLogger],
  exports: [AppLogger],
})
export class LoggerModule {}
