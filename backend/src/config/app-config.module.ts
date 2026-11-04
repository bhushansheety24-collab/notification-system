import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppConfigService } from './app-config.service.js';
import { configuration } from './configuration.js';
import { NodeEnvironment } from './env.enums.js';
import { validateEnvironment } from './env.validation.js';

/**
 * Single source of truth for configuration.
 *
 * - loads `.env.<NODE_ENV>` then `.env`
 * - validates the merged environment at boot (fail fast)
 * - exposes the typed `AppConfigService` globally
 */
@Global()
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      expandVariables: true,
      envFilePath: [
        `.env.${process.env.NODE_ENV ?? NodeEnvironment.Development}`,
        '.env',
      ],
      validate: validateEnvironment,
      load: [configuration],
    }),
  ],
  providers: [AppConfigService],
  exports: [ConfigModule, AppConfigService],
})
export class AppConfigModule {}
