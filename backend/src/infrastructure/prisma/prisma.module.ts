import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service.js';

/**
 * Exposes one Prisma Client instance to every feature module.
 *
 * Global because database access is infrastructure, not a feature: importing
 * `PrismaModule` in every module that touches data would add ceremony without
 * any isolation benefit.
 */
@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class PrismaModule {}
