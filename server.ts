import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_USOS_PATHS = new Set([
  'terms/terms_index',
  'courses/course',
  'courses/course_edition',
  'tt/course_edition',
  'users/users',
]);

const USOS_UPSTREAMS = [
  'https://usosapps.uw.edu.pl/services',
  'https://apps.usos.uw.edu.pl/services',
];

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  const port = Number(process.env.PORT) || 3000;

  // Strict allowlisted server-side proxy for UW USOS API (avoids browser CORS & JSONP script errors)
  app.get('/api/usos/*', async (req, res) => {
    const subPath = String((req.params as Record<string, string>)[0] || '').replace(/^\/+|\/+$/g, '');
    if (!ALLOWED_USOS_PATHS.has(subPath)) {
      res.status(400).json({ error: 'Unsupported USOS endpoint' });
      return;
    }

    const queryIdx = req.originalUrl.indexOf('?');
    const queryString = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : '';

    for (const base of USOS_UPSTREAMS) {
      const targetUrl = `${base}/${subPath}${queryString}`;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const upstream = await fetch(targetUrl, {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        clearTimeout(timer);

        const text = await upstream.text();
        res.status(upstream.status);
        res.type(upstream.headers.get('content-type') || 'application/json');
        res.send(text);
        return;
      } catch {
        // Try next upstream or fall through to 502
      }
    }

    res.status(502).json({ error: 'USOS_UNREACHABLE' });
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

startServer();
