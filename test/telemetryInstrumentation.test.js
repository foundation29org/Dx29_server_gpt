'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  instrumentationOptions,
  isUntrackedDependency,
  redactPermalinkSpan
} = require('../services/telemetryInstrumentation');

test('drops internal Azure calls and keeps external services as dependencies', () => {
  const cases = [
    // [host, expected untracked]
    ['dx29gpt.blob.core.windows.net', true],
    ['dxgpt.webpubsub.azure.com', true],
    ['api.cognitive.microsofttranslator.com', true],
    ['DX29GPT.BLOB.CORE.WINDOWS.NET:443', true],
    ['westeurope.livediagnostics.monitor.azure.com', true],
    ['settings.sdk.monitor.azure.com', true],
    ['dxgptindia.openai.azure.com', false],
    ['dxgptdocumentai.cognitiveservices.azure.com', false],
    ['api.perplexity.ai', false],
    ['f29-backend.calmdesert-10724c3e.westeurope.azurecontainerapps.io', false],
    // Un sufijo parecido no basta: tiene que ser el dominio.
    ['blob.core.windows.net.attacker.test', false]
  ];
  for (const [host, expected] of cases) {
    assert.equal(isUntrackedDependency({ hostname: host }), expected, host);
  }
  assert.equal(isUntrackedDependency({ host: 'dx29gpt.blob.core.windows.net:443' }), true);
  assert.equal(isUntrackedDependency({}), false);
  assert.equal(isUntrackedDependency(undefined), false);
});

test('keeps incoming requests and turns off SDK and database spans', () => {
  const options = instrumentationOptions();
  assert.equal(options.http.enabled, true);
  assert.equal(options.http.ignoreOutgoingRequestHook, isUntrackedDependency);
  assert.equal(options.http.ignoreIncomingRequestHook, undefined);
  for (const name of ['azureSdk', 'mongoDb', 'mySql', 'postgreSql', 'redis', 'redis4']) {
    assert.equal(options[name].enabled, false, name);
  }
  // Cada llamada devuelve un objeto nuevo: el SDK puede modificarlo sin efectos.
  assert.notEqual(instrumentationOptions(), options);
});

test('removes the permalink id from the request spans and leaves the rest alone', () => {
  const run = (name, attributes) => {
    const span = {
      name,
      attributes: { ...attributes },
      setAttribute(key, value) { this.attributes[key] = value; },
      updateName(value) { this.name = value; }
    };
    instrumentationOptions().http.applyCustomAttributesOnSpan(span);
    return span;
  };

  const permalink = run('GET /api/internal/permalink/abc123', {
    'http.url': 'https://dxgpt.app/api/internal/permalink/abc123?x=1',
    'http.target': '/api/internal/permalink/abc123?x=1',
    'url.path': '/api/internal/permalink/abc123',
    'http.method': 'GET'
  });
  assert.equal(JSON.stringify([permalink.name, permalink.attributes]).includes('abc123'), false);
  assert.equal(permalink.attributes['http.target'], '/api/internal/permalink/[id]?x=1');
  assert.equal(permalink.attributes['http.method'], 'GET');

  const other = { 'http.target': '/api/diagnose', 'url.path': '/api/internal/permalink' };
  assert.deepEqual(run('POST', other).attributes, other);
  assert.doesNotThrow(() => redactPermalinkSpan(undefined));
});
