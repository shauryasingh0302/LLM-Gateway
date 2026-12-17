module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.integration.ts'],
  testTimeout: 30000,
};
