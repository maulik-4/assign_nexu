import fs from 'fs';
import os from 'os';
import path from 'path';
import { Worker } from 'bullmq';
import { pool } from './db';
import { logger } from './logger';
import {
  BOOKING_QUEUE_NAME,
  createBullConnection,
  enqueueBookingConfirmation,
  closeQueue,
} from './queue';

const HEARTBEAT_PATH = path.join(os.tmpdir(), 'worker-heartbeat');

function writeHeartbeat(): void {
  try {
    fs.writeFileSync(HEARTBEAT_PATH, String(Date.now()), 'utf8');
  } catch (err) {
    logger.error({ err }, 'Failed to write worker heartbeat');
  }
}

async function requeueStalePendingBookings(): Promise<void> {
  try {
    const res = await pool.query(
      `SELECT id FROM bookings
       WHERE status = 'pending' AND created_at < NOW() - INTERVAL '1 minute'
       LIMIT 100`
    );

    for (const row of res.rows) {
      await enqueueBookingConfirmation(row.id);
    }

    if (res.rowCount && res.rowCount > 0) {
      logger.info({ count: res.rowCount }, 'Re-queued stale pending bookings');
    }
  } catch (err) {
    logger.error({ err }, 'Failed to re-queue stale pending bookings');
  }
}

const workerConnection = createBullConnection();

const worker = new Worker(
  BOOKING_QUEUE_NAME,
  async (job) => {
    const { bookingId } = job.data as { bookingId: string };

    // Idempotent transition: only moves pending -> confirmed, never revives cancelled
    const res = await pool.query(
      `UPDATE bookings
       SET status = 'confirmed', updated_at = NOW()
       WHERE id = $1 AND status = 'pending'
       RETURNING id, user_id, event_id, seat_id`,
      [bookingId]
    );

    if (res.rowCount && res.rowCount > 0) {
      logger.info({ bookingId, jobId: job.id }, 'Confirmation sent for booking');
    } else {
      logger.info({ bookingId, jobId: job.id }, 'Booking already confirmed or cancelled; skipping');
    }
  },
  {
    connection: workerConnection,
    concurrency: 5,
  }
);

worker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, err }, 'Booking confirmation job failed');
});

writeHeartbeat();
const heartbeatTimer = setInterval(writeHeartbeat, 15_000);
heartbeatTimer.unref();

const recoveryTimer = setInterval(requeueStalePendingBookings, 30_000);
recoveryTimer.unref();

logger.info('Worker started');

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'Shutting down worker');
  clearInterval(heartbeatTimer);
  clearInterval(recoveryTimer);

  try {
    // Waits for in-flight job(s) to finish before resolving
    await worker.close();
    await closeQueue();
    await workerConnection.quit();
    await pool.end();
    logger.info('Worker shut down cleanly');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during worker shutdown');
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
