import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { getSupabaseEnv } from './src/lib/supabaseServer.js';
import { cleanupExpiredDownloads, createStudioApp } from './src/server/app.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isProd = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 3000;

async function startServer() {
  const app = createStudioApp({ port: PORT });

  app.use(express.static(path.resolve(__dirname, 'public')));

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  cleanupExpiredDownloads();
  const cleanupTimer = setInterval(() => {
    cleanupExpiredDownloads();
  }, 60 * 60 * 1000);
  cleanupTimer.unref();

  const server = app.listen(PORT, '0.0.0.0', () => {
    const env = getSupabaseEnv();
    console.log(`[Studio Server] Running on http://localhost:${PORT}`);
    if (!env.isConfigured) {
      console.warn(
        '[Studio Server] WARNING: Supabase env vars missing. Configure SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in .env.local.'
      );
    } else {
      console.log('[Studio Server] Supabase backend configured:', env.url);
    }
  });

  const shutdown = (signal: string) => {
    console.log(`[Studio Server] Received ${signal}, shutting down gracefully...`);
    clearInterval(cleanupTimer);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
