'use strict';
const http = require('http');
const path = require('path');
const express = require('express');
const auth = require('./auth');
const api = require('./api');
const ws = require('./ws');
const manager = require('./manager');
const { DB_PATH } = require('./db');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
app.use(auth.middleware);
app.use('/api', api);
app.use(express.static(path.join(__dirname, '..', 'public'), { etag: true, maxAge: 0 }));
app.get('/healthz', (req, res) => res.json({ ok: true }));

const server = http.createServer(app);
ws.attach(server);
manager.init();

server.listen(PORT, HOST, () => {
  console.log(`Blackjack Night listening on http://${HOST}:${PORT}  (db: ${DB_PATH})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { console.log(`\n${sig} received, shutting down.`); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); });
