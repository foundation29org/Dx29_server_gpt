'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

function stubModule(modulePath, exports) {
  const resolvedPath = require.resolve(modulePath);
  require.cache[resolvedPath] = { id: resolvedPath, filename: resolvedPath, loaded: true, exports };
}

// El modelo real abre Mongo al cargarse
stubModule('../models/questionsfeedback', class FakeQuestionsFeedback {});

const { sanitizeAnswerHtml, sanitizeQuestionsFeedbackData } = require('../services/questionsFeedbackService');

test('sanitizeAnswerHtml keeps formatting tags without attributes', () => {
  assert.equal(
    sanitizeAnswerHtml('<p class="x" onclick="a()">Hola <strong>mundo</strong><br/></p>'),
    '<p>Hola <strong>mundo</strong><br></p>'
  );
});

test('sanitizeAnswerHtml drops images, scripts, styles and comments', () => {
  const out = sanitizeAnswerHtml('<img src="https://evil.example/x?d=1"><script>alert(1)</script><style>p{}</style><!-- c --><iframe src="x"></iframe>ok');
  assert.ok(!/<img|<script|<style|<iframe|<!--/i.test(out), out);
  assert.ok(out.endsWith('ok'));
});

test('sanitizeAnswerHtml keeps only http(s) links', () => {
  assert.equal(sanitizeAnswerHtml('<a href="javascript:alert(1)">x</a>'), '<a>x</a>');
  assert.equal(sanitizeAnswerHtml("<a href='data:text/html,x'>x</a>"), '<a>x</a>');
  assert.equal(
    sanitizeAnswerHtml('<a target="_blank" href="https://ok.org/a?b=1&c=2">y</a>'),
    '<a href="https://ok.org/a?b=1&amp;c=2" rel="noopener noreferrer">y</a>'
  );
});

test('sanitizeAnswerHtml escapes stray angle brackets', () => {
  assert.equal(sanitizeAnswerHtml('3 < 4 and <b>x'), '3 &lt; 4 and <b>x');
});

test('sanitizeAnswerHtml is linear on hostile input', () => {
  for (const chunk of ['<script', '<a href="', '<p ', '<']) {
    const input = chunk.repeat(Math.floor(200000 / chunk.length));
    const start = process.hrtime.bigint();
    sanitizeAnswerHtml(input);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(ms < 500, `${chunk}: ${ms} ms`);
  }
});

test('sanitizeQuestionsFeedbackData uses the new answerHtml cleaner', () => {
  const out = sanitizeQuestionsFeedbackData({ myuuid: ' u ', answerHtml: '<p>a</p><img src="https://x">' });
  assert.equal(out.answerHtml, '<p>a</p>');
});
