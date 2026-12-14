'use strict';

// Render Web Service health endpoint. The Telegram polling worker starts
// when bot.js is loaded; this tiny HTTP server keeps the Render service healthy.
require('./bot.js');
const http = require('node:http');
const port = Number(process.env.PORT || 3000);
const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('TFP Telegram Bot is running');
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});
server.listen(port, '0.0.0.0', () => console.log(`Health server listening on ${port}`));
