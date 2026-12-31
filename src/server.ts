import { app } from './app';
import { env } from './env';
import { pool } from './db';
import { redis } from './redis';
import { closeQueue } from './queue';
import { logger } from './logger';

const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT }, 'API server listening');
});

function shutdown(signal: string): void {
  logger.info({ signal }, 'Shutting down API server');

  const forceExit = setTimeout(() => {
    logger.error('Graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  server.close(async () => {
    try {
      await closeQueue();
      await pool.end();
      await redis.quit();
      logger.info('DB and Redis closed, exiting');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during shutdown');
      process.exit(1);
    }
  });

  server.closeIdleConnections();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
