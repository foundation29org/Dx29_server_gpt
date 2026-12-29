'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

function stubModule(modulePath, exports) {
  const resolvedPath = require.resolve(modulePath);
  require.cache[resolvedPath] = { id: resolvedPath, filename: resolvedPath, loaded: true, exports };
}

stubModule('../config', { openDxAccessToken: { blobAccount: 'fakeaccount', key: Buffer.from('fake').toString('base64') } });
stubModule('../services/insights', { error() {}, warn() {}, info() {} });

const { isSafeBlobId } = require('../services/blobOpenDx29');

test('isSafeBlobId accepts real tenant and subscription ids', () => {
  for (const id of ['dxgpt-prod', 'salud-gpt-prod', 'dxeugpt-prod', 'u-0123456789abcdef01234567', 'Some_Mixed-Case123']) {
    assert.equal(isSafeBlobId(id), true, id);
  }
});

test('isSafeBlobId rejects anything that could change the blob path', () => {
  for (const id of ['../x', 'a/b', 'a\\b', 'a b', '', 'x'.repeat(65), 'tenant%2F..', null, undefined, 42, ['dxgpt-prod']]) {
    assert.equal(isSafeBlobId(id), false, String(id));
  }
});
