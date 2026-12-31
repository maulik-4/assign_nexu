import express from 'express';
import helmet from 'helmet';
import { apiLimiter } from './middleware/rateLimit';
import { errorHandler } from './middleware/error';
import healthRoutes from './routes/health';
import authRoutes from './routes/auth';
import eventsRoutes from './routes/events';
import bookingsRoutes from './routes/bookings';

export const app = express();

app.set('trust proxy', 1);
app.use(helmet());
app.use(express.json({ limit: '100kb' }));
app.use(apiLimiter);

app.use('/health', healthRoutes);
app.use('/auth', authRoutes);
app.use('/events', eventsRoutes);
app.use('/bookings', bookingsRoutes);

app.use(errorHandler);
