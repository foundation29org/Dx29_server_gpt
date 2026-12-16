'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const bodyParser = require('body-parser');
const sanitizeInput = require('../middlewares/sanitizeInput');

function startApp() {
  const app = express();
  app.use(bodyParser.json({ limit: '5mb' }));
  app.use(sanitizeInput);
  app.post('/echo', (req, res) => res.json({ body: req.body, query: req.query }));
  return new Promise(resolve => {
    const server = app.listen(0, () => resolve(server));
  });
}

function post(server, path, payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request({ port: server.address().port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve(JSON.parse(out)));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('leaves a normal diagnosis payload untouched, including "$" inside values', async () => {
  const server = await startApp();
  try {
    const payload = {
      description: 'Dolor de cabeza desde hace 3 días, coste 5$ de analítica, {"$ne": 1} como texto',
      myuuid: 'abc-123', lang: 'es', timezone: 'Europe/Madrid',
      diseases_list: ['a', 'b'], iframeParams: { showPanel: true, nested: { list: [1, 2, { x: 'y' }] } },
      empty: null, count: 0, flag: false
    };
    const res = await post(server, '/echo?lang=es&page=2', payload);
    assert.deepEqual(res.body, payload);
    assert.deepEqual(res.query, { lang: 'es', page: '2' });
  } finally { server.close(); }
});

test('drops keys that start with "$" at any depth, in body and query', async () => {
  const server = await startApp();
  try {
    const res = await post(server, '/echo?$where=1&ok=1', { email: { $ne: null }, a: [{ b: { $gt: '' }, c: 1 }], $or: [1] });
    assert.deepEqual(res.body, { email: {}, a: [{ b: {}, c: 1 }] });
    assert.deepEqual(res.query, { ok: '1' });
  } finally { server.close(); }
});
