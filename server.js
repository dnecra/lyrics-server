const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 1312;
const PUBLIC_DIR = path.join(__dirname, 'public');
const FILES = new Map([
    ['/', { path: path.join(PUBLIC_DIR, 'migrate.html'), contentType: 'text/html; charset=utf-8' }],
    ['/icons/icon.png', {
        path: path.join(PUBLIC_DIR, 'icons', 'icon.png'),
        contentType: 'image/png'
    }]
]);

const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, `http://${request.headers.host || 'localhost'}`).pathname;
    const file = FILES.get(pathname);
    if (!file) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not found');
        return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' });
        response.end();
        return;
    }

    fs.stat(file.path, (error, stats) => {
        if (error || !stats.isFile()) {
            response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            response.end('Unable to load requested file');
            return;
        }

        response.writeHead(200, {
            'Content-Type': file.contentType,
            'Content-Length': stats.size,
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff'
        });

        if (request.method === 'HEAD') {
            response.end();
            return;
        }

        fs.createReadStream(file.path).pipe(response);
    });
});

server.listen(PORT, () => {
    console.log(`Migration page available at http://127.0.0.1:${PORT}/`);
});
