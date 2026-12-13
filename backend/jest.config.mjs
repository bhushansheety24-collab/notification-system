import { createDefaultEsmPreset } from 'ts-jest';

/**
 * Unit-test configuration.
 *
 * The package is native ESM ("type": "module") and the generated Prisma client
 * uses `import.meta`, so ts-jest runs in ESM mode. Jest therefore needs
 * `--experimental-vm-modules`, which the npm scripts pass to Node. Sources use
 * `.js` import extensions (NodeNext resolution); the moduleNameMapper strips
 * them so Jest resolves the matching `.ts` file.
 *
 * @type {import('ts-jest').JestConfigWithTsJest}
 */
const config = {
  ...createDefaultEsmPreset({ tsconfig: './tsconfig.spec.json' }),
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  setupFilesAfterEnv: ['<rootDir>/test/support/jest.setup.ts'],
  testMatch: ['**/*.spec.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  clearMocks: true,
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.spec.ts',
    '!src/generated/**',
    '!src/main.ts',
    '!src/worker.ts',
    '!src/**/*.module.ts',
    '!src/**/*.dto.ts',
    '!src/**/*.types.ts',
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'text-summary', 'lcov'],
  // Floors for the core delivery logic: CI fails if coverage drops below them.
  coverageThreshold: {
    './src/modules/providers/failover/': { lines: 75, branches: 75 },
    './src/modules/queue/workers/': { lines: 85, branches: 60 },
    './src/modules/queue/dead-letter/dead-letter.service.ts': { lines: 75 },
    './src/modules/notifications/rate-limit.guard.ts': { lines: 95 },
  },
};

export default config;
