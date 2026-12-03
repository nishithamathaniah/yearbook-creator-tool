// Local server: `npm start`, then open http://localhost:8080 (passcode: yearbook, or $APP_PASSWORD).
// Serves the static app and runs the api/*.js functions the same way Vercel does.
// Without Redis/Blob settings, shared data is kept in ./.data/ (good for trying it out on one machine).
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 8080;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    const api = url.pathname.match(/^\/api\/([a-z]+)$/);
    if (api) {
      const mod = await import(path.join(root, 'api', api[1] + '.js')).catch(() => null);
      const handler = mod?.default?.fetch;
      if (!handler) { res.writeHead(404); return res.end('Not found'); }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks);
      const response = await handler(new Request(url, { method: req.method, headers: req.headers, body }));
      const headers = {};
      response.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(response.status, headers);
      if (response.body) for await (const c of response.body) res.write(c);
      return res.end();
    }
    let p = decodeURIComponent(url.pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.normalize(path.join(root, p));
    const rel = path.relative(root, file);
    if (rel.startsWith('..') || rel.split(path.sep).some((s) => s.startsWith('.')) || /^(api|node_modules)\b/.test(rel)) { res.writeHead(403); return res.end('Forbidden'); }
    const data = await fs.readFile(file);
    res.writeHead(200, { 'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch (e) {
    if (!res.headersSent) res.writeHead(e.code === 'ENOENT' ? 404 : 500);
    res.end(e.code === 'ENOENT' ? 'Not found' : 'Server error');
    if (e.code !== 'ENOENT') console.error(e);
  }
}).listen(port, () => console.log(`Yearbook Creator running at http://localhost:${port}`));
