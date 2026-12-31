import fs from 'fs';
import path from 'path';
import bcrypt from 'bcrypt';
import request from 'supertest';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.PORT = '3000';
process.env.DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/ticket_booking_test';
process.env.REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
process.env.JWT_SECRET =
  process.env.JWT_SECRET || 'test-jwt-secret-at-least-32-chars-long';
process.env.AWS_REGION = process.env.AWS_REGION || 'ap-southeast-2';
process.env.S3_BUCKET = process.env.S3_BUCKET || 'test-bucket';

vi.mock('../src/s3', () => ({
  uploadBanner: vi.fn(async () => 'banners/test-banner.png'),
  getPresignedBannerUrl: vi.fn(async (key: string) => `https://s3.test/${key}`),
}));

import { app } from '../src/app';
import { pool } from '../src/db';
import { redis } from '../src/redis';
import { closeQueue } from '../src/queue';

// Minimal valid 1x1 PNG magic bytes + header
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

let userToken = '';
let user2Token = '';
let adminToken = '';
let eventId = '';

beforeAll(async () => {
  const migrationSql = fs.readFileSync(
    path.resolve(__dirname, '..', 'migrations', '001_init.sql'),
    'utf8'
  );
  await pool.query(migrationSql);
  await pool.query('TRUNCATE TABLE bookings, seats, events, users CASCADE');

  // Create an admin user directly for event creation tests
  const adminHash = await bcrypt.hash('AdminPass123!', 10);
  await pool.query(
    `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'admin')`,
    ['admin@test.com', adminHash]
  );

  const adminLogin = await request(app)
    .post('/auth/login')
    .send({ email: 'admin@test.com', password: 'AdminPass123!' });
  adminToken = adminLogin.body.token;
});

afterAll(async () => {
  await closeQueue();
  await pool.end();
  await redis.quit();
});

describe('Health endpoints', () => {
  it('GET /health/live and /health/ready return 200', async () => {
    const live = await request(app).get('/health/live');
    expect(live.status).toBe(200);
    expect(live.body.status).toBe('ok');

    const ready = await request(app).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('ok');
  });
});

describe('Auth endpoints', () => {
  it('registers a user with role "user" even if role is supplied', async () => {
    const res = await request(app)
      .post('/auth/register')
      .send({ email: 'user1@test.com', password: 'Password123!', role: 'admin' });

    expect(res.status).toBe(201);
    expect(res.body.role).toBe('user');

    const dup = await request(app)
      .post('/auth/register')
      .send({ email: 'user1@test.com', password: 'Password123!' });
    expect(dup.status).toBe(409);

    const reg2 = await request(app)
      .post('/auth/register')
      .send({ email: 'user2@test.com', password: 'Password123!' });
    expect(reg2.status).toBe(201);
  });

  it('logs in and rejects invalid credentials', async () => {
    const bad = await request(app)
      .post('/auth/login')
      .send({ email: 'user1@test.com', password: 'WrongPassword' });
    expect(bad.status).toBe(401);

    const login1 = await request(app)
      .post('/auth/login')
      .send({ email: 'user1@test.com', password: 'Password123!' });
    expect(login1.status).toBe(200);
    expect(login1.body.token).toBeTypeOf('string');
    userToken = login1.body.token;

    const login2 = await request(app)
      .post('/auth/login')
      .send({ email: 'user2@test.com', password: 'Password123!' });
    user2Token = login2.body.token;
  });
});

describe('Events & Bookings', () => {
  it('rejects non-admin event creation and invalid banner bytes', async () => {
    const forbidden = await request(app)
      .post('/events')
      .set('Authorization', `Bearer ${userToken}`)
      .field('title', 'Rock Concert')
      .field('date', '2027-01-15T19:00:00Z')
      .field('seatCount', '10')
      .attach('banner', VALID_PNG, { filename: 'banner.png', contentType: 'image/png' });
    expect(forbidden.status).toBe(403);

    const fakeImage = await request(app)
      .post('/events')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('title', 'Rock Concert')
      .field('date', '2027-01-15T19:00:00Z')
      .field('seatCount', '10')
      .attach('banner', Buffer.from('not-actually-a-png-file'), {
        filename: 'fake.png',
        contentType: 'image/png',
      });
    expect(fakeImage.status).toBe(400);
  });

  it('creates an event with seats and returns presigned banner URL', async () => {
    const res = await request(app)
      .post('/events')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('title', 'Rock Concert')
      .field('date', '2027-01-15T19:00:00Z')
      .field('seatCount', '10')
      .attach('banner', VALID_PNG, { filename: 'banner.png', contentType: 'image/png' });

    expect(res.status).toBe(201);
    eventId = res.body.id;

    const list = await request(app).get('/events');
    expect(list.status).toBe(200);
    expect(list.body[0].availableSeats).toBe(10);
    expect(list.body[0].bannerUrl).toContain('https://s3.test/');

    const detail = await request(app).get(`/events/${eventId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.seats).toHaveLength(10);
  });

  it('handles 50 parallel booking requests for one seat: exactly 1 succeeds (201) and 49 get 409', async () => {
    const requests = Array.from({ length: 50 }, () =>
      request(app)
        .post(`/events/${eventId}/bookings`)
        .set('Authorization', `Bearer ${userToken}`)
        .send({ seatNumber: 1 })
    );

    const responses = await Promise.all(requests);
    const statuses = responses.map((r) => r.status);
    const created = statuses.filter((s) => s === 201);
    const conflicts = statuses.filter((s) => s === 409);

    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(49);
  });

  it('lists own bookings and enforces owner-only cancellation that frees the seat', async () => {
    const ownBookings = await request(app)
      .get('/bookings')
      .set('Authorization', `Bearer ${userToken}`);
    expect(ownBookings.status).toBe(200);
    expect(ownBookings.body).toHaveLength(1);
    const bookingId = ownBookings.body[0].id;

    // Another user cannot cancel
    const forbidden = await request(app)
      .delete(`/bookings/${bookingId}`)
      .set('Authorization', `Bearer ${user2Token}`);
    expect(forbidden.status).toBe(403);

    // Owner cancels
    const cancelled = await request(app)
      .delete(`/bookings/${bookingId}`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');

    // Seat 1 is now available again for user2
    const rebook = await request(app)
      .post(`/events/${eventId}/bookings`)
      .set('Authorization', `Bearer ${user2Token}`)
      .send({ seatNumber: 1 });
    expect(rebook.status).toBe(201);
  });
});
