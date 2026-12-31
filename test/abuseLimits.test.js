'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

function stubModule(relativePath, exports) {
  const filename = require.resolve(path.join(__dirname, relativePath));
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

const sentMails = [];
stubModule('../services/aiUtils', { resolveDiagnoseModel: (model) => model });
stubModule('../services/advancedDiagnose', { ADVANCED_DIAGNOSE_MODEL: 'x', isAdvancedModelKey: () => false });
stubModule('../services/insights', { error: () => {}, trackEvent: () => {} });
stubModule('../services/email', { sendMailError: async (...args) => { sentMails.push(args); } });
stubModule('../models/opinionstats', class {
  async save() { throw new Error('Mongo down'); }
});

const { isEmail } = require('../services/emailFormat');
const { smartLimiter } = require('../services/rateLimiter');

test('isEmail accepts normal addresses and answers at once to huge ones', () => {
  assert.equal(isEmail('persona@example.org'), true);
  assert.equal(isEmail('persona@example'), false);
  assert.equal(isEmail({ $ne: null }), false);
  const start = Date.now();
  assert.equal(isEmail('a@' + 'a.'.repeat(500000) + '@'), false);
  assert.ok(Date.now() - start < 100);
});

test('an external caller cannot avoid the limit by changing myuuid', async () => {
  const originalEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const app = express();
  app.use(express.json());
  app.use(smartLimiter);
  app.post('/', (_req, res) => res.end('ok'));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 20 });
  const post = (i, ip) => new Promise((resolve, reject) => {
    const req = http.request({
      agent,
      host: '127.0.0.1',
      port: server.address().port,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tenant-id': 'otro', 'x-client-ip': ip }
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(JSON.stringify({ myuuid: 'sesion-' + i }));
  });
  try {
    const codes = await Promise.all(Array.from({ length: 1010 }, (_, i) => post(i, '203.0.113.9')));
    assert.equal(codes.filter((code) => code === 200).length, 1000);
    assert.equal(codes.filter((code) => code === 429).length, 10);
    assert.equal(await post(0, '203.0.113.10'), 200);
  } finally {
    agent.destroy();
    server.close();
    if (originalEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnv;
  }
});

test('a failed vote never mails the clinical case', async () => {
  const { opinion } = require('../services/opinionService');
  let status;
  const res = { status: (code) => { status = code; return res; }, send: () => res };
  await opinion({
    headers: { 'x-tenant-id': 'dxgpt-prod' },
    body: {
      value: 'CASO CLINICO SECRETO',
      myuuid: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
      lang: 'es',
      vote: 'up',
      versionModel: 'x'
    }
  }, res);
  assert.equal(status, 500);
  assert.equal(sentMails.length, 1);
  assert.ok(!JSON.stringify(sentMails).includes('SECRETO'));
  assert.ok(JSON.stringify(sentMails).includes('Mongo down'));
});
