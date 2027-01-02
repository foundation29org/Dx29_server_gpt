'use strict';

// Reduce una imagen que pasa del límite de tamaño de Claude. Solo la usa
// claudeFoundry.js: Sol recibe siempre la imagen original.

// Claude reduce por su cuenta cualquier imagen a 2576 px de lado mayor, así que enviarla
// ya a ese tamaño no le quita detalle:
// https://platform.claude.com/docs/en/build-with-claude/vision
const MAX_SIDE_PX = 2576;
// La segunda calidad es para imágenes con mucho grano, que a 90 podrían no caber.
const JPEG_QUALITIES = [90, 75];

// Devuelve { mediaType, data } en base64, o null si ni así cabe en maxBase64Bytes.
// Lanza un error si la imagen no se puede leer.
async function shrinkImageForClaude(base64, maxBase64Bytes) {
  // Se carga aquí y no arriba: es una librería nativa y solo hace falta con estas imágenes
  const sharp = require('sharp');
  const input = Buffer.from(base64, 'base64');
  for (const quality of JPEG_QUALITIES) {
    const output = await sharp(input, { failOn: 'error' })
      // El JPEG nuevo no lleva EXIF: sin esto, las fotos de móvil saldrían giradas
      .autoOrient()
      .resize({ width: MAX_SIDE_PX, height: MAX_SIDE_PX, fit: 'inside', withoutEnlargement: true })
      // Fondo blanco para los PNG con transparencia
      .flatten({ background: '#ffffff' })
      .jpeg({ quality })
      .toBuffer();
    const data = output.toString('base64');
    if (data.length <= maxBase64Bytes) {
      return { mediaType: 'image/jpeg', data };
    }
  }
  return null;
}

module.exports = { shrinkImageForClaude, MAX_SIDE_PX };
