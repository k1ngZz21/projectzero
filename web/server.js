// Serves the LinkUp web UI. It holds no database credentials and talks only to the three APIs.
import express from 'express';
import path from 'node:path';
import { ROOT, optional } from '../shared/env.js';

const port = Number(optional('WEB_PORT', 5100));
const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; connect-src 'self' http://localhost:* http://127.0.0.1:*; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'");
  next();
});
// Only public API base URLs are exposed to the browser.
app.get('/config.js', (_req, res) => {
  res.type('application/javascript').send(`window.LINKUP_CONFIG = ${JSON.stringify({
    mysqlApi: `http://localhost:${optional('MYSQL_API_PORT', 5101)}`,
    sqliteApi: `http://localhost:${optional('SQLITE_API_PORT', 5102)}`,
    mongoApi: `http://localhost:${optional('MONGO_API_PORT', 5103)}`,
  })};`);
});
app.use(express.static(path.join(ROOT, 'web', 'public')));
app.listen(port, () => console.log(`[web] LinkUp UI on http://localhost:${port}`));
