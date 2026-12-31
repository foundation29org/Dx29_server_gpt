'use strict';

// Longitud máxima de una dirección (RFC 5321). Se mira antes que la expresión: con un texto
// de megas, "a@a.a.a.a…" la hacía recorrer el resto por cada punto y bloqueaba el proceso.
const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isEmail(value) {
  return typeof value === 'string' && value.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(value);
}

module.exports = { isEmail };
