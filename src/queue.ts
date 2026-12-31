import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { env } from './env';

export const BOOKING_QUEUE_NAME = 'booking-confirmations';

export function createBullConnection(): Redis {
  return new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });
}

const queueConnection = createBullConnection();

export const bookingQueue = new Queue(BOOKING_QUEUE_NAME, {
  connection: queueConnection,
});

export async function enqueueBookingConfirmation(bookingId: string): Promise<void> {
  await bookingQueue.add(
    'confirm-booking',
    { bookingId },
    {
      jobId: bookingId,
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: true,
      removeOnFail: 100,
    }
  );
}

export async function closeQueue(): Promise<void> {
  await bookingQueue.close();
  await queueConnection.quit();
}
