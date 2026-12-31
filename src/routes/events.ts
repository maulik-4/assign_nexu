import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { pool, withTransaction } from '../db';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { HttpError } from '../middleware/error';
import { uploadBanner, getPresignedBannerUrl } from '../s3';
import { detectImageType } from '../utils/image';
import { enqueueBookingConfirmation } from '../queue';
import { logger } from '../logger';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
});

const createEventSchema = z.object({
  title: z.string().trim().min(1).max(200),
  date: z.coerce.date(),
  seatCount: z.coerce.number().int().min(1).max(1000),
});

const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

const createBookingSchema = z.object({
  seatNumber: z.number().int().positive(),
});

router.post(
  '/',
  requireAuth,
  requireAdmin,
  upload.single('banner'),
  async (req, res, next) => {
    try {
      const { title, date, seatCount } = createEventSchema.parse(req.body);

      if (!req.file) {
        throw new HttpError(400, 'Banner image is required');
      }

      const detected = detectImageType(req.file.buffer);
      if (!detected) {
        throw new HttpError(400, 'Banner must be a valid JPEG, PNG, or WebP image');
      }

      const bannerKey = await uploadBanner(req.file.buffer, detected.mime, detected.ext);

      const event = await withTransaction(async (client) => {
        const eventRes = await client.query(
          `INSERT INTO events (title, event_date, seat_count, banner_key)
           VALUES ($1, $2, $3, $4)
           RETURNING id, title, event_date, seat_count, banner_key, created_at`,
          [title, date.toISOString(), seatCount, bannerKey]
        );
        const created = eventRes.rows[0];

        await client.query(
          `INSERT INTO seats (event_id, seat_number)
           SELECT $1, generate_series(1, $2)`,
          [created.id, seatCount]
        );

        return created;
      });

      res.status(201).json(event);
    } catch (err) {
      next(err);
    }
  }
);

router.get('/', async (_req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT e.id, e.title, e.event_date, e.seat_count, e.banner_key, e.created_at,
              COUNT(s.id) FILTER (WHERE s.status = 'available')::int AS available_seats
       FROM events e
       LEFT JOIN seats s ON s.event_id = e.id
       GROUP BY e.id
       ORDER BY e.event_date ASC`
    );

    const events = await Promise.all(
      result.rows.map(async (row) => ({
        id: row.id,
        title: row.title,
        eventDate: row.event_date,
        seatCount: row.seat_count,
        availableSeats: row.available_seats,
        bannerUrl: await getPresignedBannerUrl(row.banner_key),
        createdAt: row.created_at,
      }))
    );

    res.json(events);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const { id } = uuidParamSchema.parse(req.params);

    const eventRes = await pool.query(
      `SELECT id, title, event_date, seat_count, banner_key, created_at
       FROM events WHERE id = $1`,
      [id]
    );

    const event = eventRes.rows[0];
    if (!event) {
      throw new HttpError(404, 'Event not found');
    }

    const seatsRes = await pool.query(
      `SELECT id, seat_number, status
       FROM seats
       WHERE event_id = $1
       ORDER BY seat_number ASC`,
      [id]
    );

    const availableSeats = seatsRes.rows.filter((s) => s.status === 'available').length;
    const bannerUrl = await getPresignedBannerUrl(event.banner_key);

    res.json({
      id: event.id,
      title: event.title,
      eventDate: event.event_date,
      seatCount: event.seat_count,
      availableSeats,
      bannerUrl,
      createdAt: event.created_at,
      seats: seatsRes.rows.map((s) => ({
        id: s.id,
        seatNumber: s.seat_number,
        status: s.status,
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/bookings', requireAuth, async (req, res, next) => {
  try {
    const { id: eventId } = uuidParamSchema.parse(req.params);
    const { seatNumber } = createBookingSchema.parse(req.body);
    const userId = req.user!.sub;

    const booking = await withTransaction(async (client) => {
      const seatRes = await client.query(
        `UPDATE seats
         SET status = 'booked'
         WHERE event_id = $1 AND seat_number = $2 AND status = 'available'
         RETURNING id`,
        [eventId, seatNumber]
      );

      if (seatRes.rowCount === 0) {
        throw new HttpError(409, 'Seat is not available');
      }

      const seatId = seatRes.rows[0].id;
      const bookingRes = await client.query(
        `INSERT INTO bookings (user_id, event_id, seat_id, status)
         VALUES ($1, $2, $3, 'pending')
         RETURNING id, user_id, event_id, seat_id, status, created_at`,
        [userId, eventId, seatId]
      );

      return bookingRes.rows[0];
    });

    try {
      await enqueueBookingConfirmation(booking.id);
    } catch (err) {
      logger.error(
        { err, bookingId: booking.id },
        'Failed to enqueue booking confirmation; worker will recover'
      );
    }

    res.status(201).json(booking);
  } catch (err) {
    next(err);
  }
});

export default router;
