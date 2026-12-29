import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const firmwareDir = path.join(rootDir, 'firmware');
const host = '127.0.0.1';
const port = Number(process.env.PORT) || 8000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.hex': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function isFlashableHex(name) {
  const lower = name.toLowerCase();
  return lower.endsWith('.hex') && !lower.endsWith('.with_bootloader.hex');
}

function getFirmwareManifest() {
  if (!fs.existsSync(firmwareDir)) {
    return { files: [] };
  }

  const files = fs
    .readdirSync(firmwareDir)
    .filter((name) => {
      if (!isFlashableHex(name)) {
        return false;
      }
      const stat = fs.statSync(path.join(firmwareDir, name));
      return stat.isFile();
    })
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      path: './firmware/' + encodeURIComponent(name),
      size: fs.statSync(path.join(firmwareDir, name)).size,
    }));

  return { files };
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${host}:${port}`);
  let pathname;
  try {
    pathname = decodeURIComponent(reqUrl.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (pathname === '/firmware/manifest.json') {
    const payload = JSON.stringify(getFirmwareManifest(), null, 2);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(payload);
    return;
  }

  if (pathname === '/') {
    pathname = '/index.html';
  }

  const resolvedPath = path.resolve(rootDir, '.' + pathname);
  const relative = path.relative(rootDir, resolvedPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(resolvedPath).pipe(res);
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Close the existing server or set PORT.`);
  } else {
    console.error(err.message);
  }
  process.exit(1);
});

server.listen(port, host, () => {
  console.log(`Arduino Nano Web Flasher running at http://localhost:${port}`);
  console.log('Press Ctrl+C to stop.');
});
