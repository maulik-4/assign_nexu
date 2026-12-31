import { Router } from 'express';
import { pool } from '../db';
import { redis } from '../redis';
import { logger } from '../logger';

const router = Router();

router.get('/live', (_req, res) => {
  res.json({ status: 'ok' });
});

router.get('/ready', async (_req, res) => {
  try {
    await Promise.all([pool.query('SELECT 1'), redis.ping()]);
    res.json({ status: 'ok' });
  } catch (err) {
    logger.error({ err }, 'Readiness check failed');
    res.status(503).json({ status: 'unavailable' });
  }
});

export default router;
