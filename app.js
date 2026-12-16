/*
* EXPRESS CONFIGURATION FILE
*/
'use strict'

const express = require('express');
const sanitizeInput = require('./middlewares/sanitizeInput');
const compression = require('compression');
const bodyParser = require('body-parser');
const { correlationMiddleware } = require('./services/requestCorrelation');
const { createApimGatewayGuard } = require('./services/apimGatewayGuard');
const app = express();
app.set('trust proxy', 1);
app.use(correlationMiddleware);
// Antes de leer el cuerpo: lo que no llega por el APIM se rechaza sin procesarlo
app.use(createApimGatewayGuard());
app.use(compression());
const api = require('./routes');
const cors = require('cors');

const isLocal = process.env.NODE_ENV === 'local'
if (isLocal) {
  app.use(cors({
    origin: '*', // O pon la URL de tu frontend, ej: 'http://localhost:4200'
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Ocp-Apim-Subscription-Key', 'X-MS-AUTH-TOKEN', 'X-Tenant-Id', 'x-subscription-id', 'X-Correlation-Id'],
    exposedHeaders: ['X-Correlation-Id'],
  }));
}

// Middlewares básicos
// Los JSON son solo texto: los archivos y el audio van por multer, con sus propios límites. Lo
// mayor es /medical/summarize, 400.000 caracteres (hasta 1,6 MB en UTF-8). 5 MB deja margen y
// evita que unas pocas peticiones enormes llenen la memoria al parsearlas.
const MAX_BODY_SIZE = '5mb';
app.use(bodyParser.urlencoded({ limit: MAX_BODY_SIZE, extended: false }));
app.use(bodyParser.json({ limit: MAX_BODY_SIZE }));
// quita claves "$..." de body, query y params: evita inyeccion de operadores de MongoDB
app.use(sanitizeInput);


// API y //rutas
app.use('/api', api);

// Middleware general para redireccionar rutas sin /api a /api
/*app.use((req, res, next) => {
  // Verificar si la ruta no empieza con /api
  if (!req.path.startsWith('/api')) {
    // Reescribir la URL para añadir el prefijo /api
    req.url = '/api' + req.url;
    // Reenviar a las rutas de la API
    return api(req, res, next);
  }
  next();
});*/

module.exports = app;