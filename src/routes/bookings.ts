import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db';
import { requireAuth } from '../middleware/auth';
import { HttpError } from '../middleware/error';

const router = Router();

const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

router.get('/', requireAuth, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT b.id, b.event_id, b.seat_id, b.status, b.created_at, b.updated_at,
              e.title AS event_title, e.event_date,
              s.seat_number
       FROM bookings b
       JOIN events e ON e.id = b.event_id
       JOIN seats s ON s.id = b.seat_id
       WHERE b.user_id = $1
       ORDER BY b.created_at DESC`,
      [req.user!.sub]
    );

    res.json(result.rows);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', requireAuth, async (req, res, next) => {
  try {
    const { id } = uuidParamSchema.parse(req.params);
    const userId = req.user!.sub;

    const cancelled = await withTransaction(async (client) => {
      const bookingRes = await client.query(
        `SELECT id, user_id, seat_id, status
         FROM bookings
         WHERE id = $1
         FOR UPDATE`,
        [id]
      );

      const booking = bookingRes.rows[0];
      if (!booking) {
        throw new HttpError(404, 'Booking not found');
      }
      if (booking.user_id !== userId) {
        throw new HttpError(403, 'Not authorized to cancel this booking');
      }
      if (booking.status === 'cancelled') {
        throw new HttpError(409, 'Booking is already cancelled');
      }

      await client.query(
        `UPDATE bookings SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
        [id]
      );
      await client.query(
        `UPDATE seats SET status = 'available' WHERE id = $1`,
        [booking.seat_id]
      );

      return { id: booking.id, status: 'cancelled' };
    });

    res.json(cancelled);
  } catch (err) {
    next(err);
  }
});

export default router;
