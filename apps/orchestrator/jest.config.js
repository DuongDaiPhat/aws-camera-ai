/** @type {import('jest').Config} */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  // Integration test dùng Docker được chạy riêng bằng `pnpm test:integration`.
  testRegex: '^(?!.*\\.integration\\.spec\\.ts$).*\\.spec\\.ts$',
  transform: { '^.+\\.ts$': 'ts-jest' },
  moduleNameMapper: {
    '^@nestjs/bullmq$': '<rootDir>/test/support/mocks/nestjs-bullmq.ts',
  },
  collectCoverageFrom: ['src/**/*.ts', '!src/main.ts', '!src/**/*.module.ts'],
  coverageDirectory: './coverage',
  testEnvironment: 'node',
  // Bound memory when backend, web and Docker integration gates share a host.
  maxWorkers: 2,
  // DoD: coverage core logic >= 60% (NFR-07)
  coverageThreshold: {
    global: { branches: 50, functions: 60, lines: 60, statements: 60 },
  },
};
