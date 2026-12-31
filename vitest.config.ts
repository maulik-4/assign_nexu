import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 20000,
    hookTimeout: 20000,
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      PORT: '3000',
      DATABASE_URL:
        process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/ticket_booking',
      REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
      JWT_SECRET:
        process.env.JWT_SECRET || 'test-jwt-secret-at-least-32-chars-long',
      AWS_REGION: process.env.AWS_REGION || 'ap-southeast-2',
      S3_BUCKET: process.env.S3_BUCKET || 'test-bucket',
    },
  },
});
