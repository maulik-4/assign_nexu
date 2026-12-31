import bcrypt from 'bcrypt';
import { z } from 'zod';
import { pool } from './db';
import { redis } from './redis';
import { logger } from './logger';

const seedEnvSchema = z.object({
  ADMIN_EMAIL: z.string().trim().email().toLowerCase(),
  ADMIN_PASSWORD: z.string().min(8),
});

async function seed(): Promise<void> {
  const parsed = seedEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    logger.error({ errors: parsed.error.flatten().fieldErrors }, 'Missing ADMIN_EMAIL or ADMIN_PASSWORD');
    process.exit(1);
  }

  const { ADMIN_EMAIL, ADMIN_PASSWORD } = parsed.data;
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 10);

  const res = await pool.query(
    `INSERT INTO users (email, password_hash, role)
     VALUES ($1, $2, 'admin')
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [ADMIN_EMAIL, passwordHash]
  );

  if (res.rowCount && res.rowCount > 0) {
    logger.info({ email: ADMIN_EMAIL }, 'Admin user created');
  } else {
    logger.info({ email: ADMIN_EMAIL }, 'Admin user already exists');
  }
}

seed()
  .then(async () => {
    await pool.end();
    await redis.quit();
  })
  .catch(async (err) => {
    logger.error({ err }, 'Seed failed');
    await pool.end();
    await redis.quit();
    process.exit(1);
  });
