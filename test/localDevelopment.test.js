'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const config = require('../config');
const { createBlobServiceClient } = require('../services/blobServiceClient');

function setForTest(t, object, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = object[key];
    if (value === undefined) delete object[key];
    else object[key] = value;
    t.after(() => {
      if (previous === undefined) delete object[key];
      else object[key] = previous;
    });
  }
}

function loadFresh(t, modulePath) {
  const resolvedPath = require.resolve(modulePath);
  t.after(() => { delete require.cache[resolvedPath]; });
  return require(resolvedPath);
}

test('local development uses MongoDB and Azurite without cloud credentials', (t) => {
  const mongoUri = 'mongodb://127.0.0.1:27017/dxgpt';
  setForTest(t, process.env, {
    NODE_ENV: 'local',
    MONGODB_URI: mongoUri,
    AZURE_STORAGE_CONNECTION_STRING: 'UseDevelopmentStorage=true'
  });
  setForTest(t, config, {
    mongodbkey: undefined,
    mongodbname: undefined,
    openDxAccessToken: undefined
  });
  const connect = t.mock.method(mongoose, 'connect', () => {});

  loadFresh(t, '../db_connect');

  assert.deepEqual(connect.mock.calls.map(({ arguments: args }) => args), [[mongoUri]]);
  assert.equal(createBlobServiceClient().url, 'http://127.0.0.1:10000/devstoreaccount1');
});

test('non-local startup keeps Cosmos DB and Azure Blob Storage even with local variables set', (t) => {
  setForTest(t, process.env, {
    NODE_ENV: 'production',
    MONGODB_URI: 'mongodb://127.0.0.1:27017/dxgpt',
    AZURE_STORAGE_CONNECTION_STRING: 'UseDevelopmentStorage=true'
  });
  setForTest(t, config, {
    NODE_ENV: 'production',
    mongodbname: 'test-cosmos-account',
    mongodbkey: 'demo/key',
    openDxAccessToken: { blobAccount: 'testblobaccount', key: Buffer.alloc(32).toString('base64') }
  });
  const connect = t.mock.method(mongoose, 'connect', () => {});

  loadFresh(t, '../db_connect');

  const [cosmosUri] = connect.mock.calls[0].arguments;
  assert.equal(new URL(cosmosUri).host, 'test-cosmos-account.mongo.cosmos.azure.com:10255');
  assert.equal(new URL(cosmosUri).pathname, '/admin');
  assert.equal(new URL(cosmosUri).password, 'demo%2Fkey');
  assert.equal(createBlobServiceClient().url, 'https://testblobaccount.blob.core.windows.net/');
});

test('local Web PubSub is optional at startup but fails requests explicitly when unconfigured', async (t) => {
  setForTest(t, process.env, { NODE_ENV: 'local' });
  setForTest(t, config, { AZURE_WEB_PUBSUB_CONNECTION_STRING: undefined });
  const pubsub = loadFresh(t, '../services/pubsubService');

  await assert.rejects(pubsub.getClientAccessToken('local-user'), /Azure Web PubSub is not configured/);
});
