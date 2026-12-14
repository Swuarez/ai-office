const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 8795;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.png': 'image/png',
  '.json': 'application/json',
};

http
  .createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);

    if (req.method === 'POST' && url === '/snap') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const m = /^data:image\/png;base64,(.*)$/s.exec(body);
        if (!m) {
          res.writeHead(400).end('bad payload');
          return;
        }
        const name = req.headers['x-snap-name'] || 'snap';
        const file = path.join(ROOT, 'renders', 'glb_' + name + '.png');
        fs.writeFileSync(file, Buffer.from(m[1], 'base64'));
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(file);
      });
      return;
    }

    const file = path.join(ROOT, url === '/' ? 'tools/glb-check/check.html' : url);
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404).end('not found: ' + url);
        return;
      }
      res.writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(data);
    });
  })
  .listen(PORT, '127.0.0.1', () => console.log('listening on http://127.0.0.1:' + PORT));
