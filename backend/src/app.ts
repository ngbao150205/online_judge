// src/app.ts
import express from 'express';
import cors from 'cors';
import { requestLogger } from './middlewares/request-logger.middleware.js';
import { notFound, errorHandler } from './middlewares/error.middleware.js';

import apiRoutes from './routes/index.js';
import prisma from './config/db.js';
import { redisClient } from './config/redis.js';
import { env } from './config/env.js';



export function createApp() {
  const app = express();

  // 1. Cho phép Frontend React truy cập API
  const origins = new Set(env.CORS_ORIGINS.split(',').map(origin => origin.trim()));
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.use(cors({ credentials: true, origin: (origin, callback) => callback(null, !origin || origins.has(origin)) }));
  app.use((req, res, next) => {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    res.setHeader("Cross-Origin-Embedder-Policy", "credentialless"); // Hoặc dùng "require-corp" nếu cần chặt chẽ hơn
    next();
  });
  app.set('etag', false);
  app.use(requestLogger);
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', async (_req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String(error.code)
          : 'UNKNOWN';
      console.error('[Health] Database failed:', code);
      return res.status(503).json({ status: 'unavailable' });
    }

    try {
      await redisClient.ping();
    } catch (error) {
      console.error(
        '[Health] Redis failed:',
        error instanceof Error ? error.name : 'UnknownError',
      );
      return res.status(503).json({ status: 'unavailable' });
    }

    return res.json({ status: 'ok' });
  });

  // Route groups and access rules are composed in routes/index.ts.
  app.use('/api', apiRoutes);
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

export default createApp;
