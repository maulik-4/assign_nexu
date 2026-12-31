import fs from 'fs';
import path from 'path';
import { pool, withTransaction } from './db';
import { redis } from './redis';
import { logger } from './logger';

async function migrate(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const dir = path.resolve(__dirname, '..', 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();

  for (const file of files) {
    const existing = await pool.query(
      'SELECT 1 FROM schema_migrations WHERE filename = $1',
      [file]
    );
    if (existing.rowCount && existing.rowCount > 0) {
      continue;
    }

    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
    });
    logger.info({ file }, 'Applied migration');
  }
}

migrate()
  .then(async () => {
    await pool.end();
    await redis.quit();
    logger.info('Migrations complete');
  })
  .catch(async (err) => {
    logger.error({ err }, 'Migration failed');
    await pool.end();
    await redis.quit();
    process.exit(1);
  });
