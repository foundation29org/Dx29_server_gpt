const insights = require('./insights');
const { errorSummary } = require('./errorSummary');
const OpinionStats = require('../models/opinionstats');
const serviceEmail = require('./email');
const { resolveDiagnoseModel } = require('./aiUtils');
const { ADVANCED_DIAGNOSE_MODEL, isAdvancedModelKey } = require('./advancedDiagnose');

const OPINION_VALUE_MAX_LENGTH = 10000;

function getHeader(req, name) {
    return req.headers[name.toLowerCase()];
}

function validateOpinionData(data) {
  const errors = [];

  if (!data || typeof data !== 'object') {
    errors.push({ field: 'request', reason: 'Request must be a JSON object' });
    return errors;
  }

  if (!data.value) {
    errors.push({ field: 'value', reason: 'Field is required' });
  } else if (typeof data.value !== 'string') {
    errors.push({ field: 'value', reason: 'Must be a string' });
  }
  // Sin límite de longitud aquí: el cliente envía texto original + traducción, que con
  // casos de hasta 8000 caracteres supera OPINION_VALUE_MAX_LENGTH. `value` no se persiste,
  // así que rechazar el voto por esto solo perdía la estadística. Se trunca al sanitizar.

  if (!data.myuuid) {
    errors.push({ field: 'myuuid', reason: 'Field is required' });
  } else if (typeof data.myuuid !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(data.myuuid)) {
    errors.push({ field: 'myuuid', reason: 'Must be a valid UUID v4' });
  }

  if (!data.vote) {
    errors.push({ field: 'vote', reason: 'Field is required' });
  } else if (typeof data.vote !== 'string' || !['up', 'down'].includes(data.vote)) {
    errors.push({ field: 'vote', reason: 'Must be either "up" or "down"' });
  }

  if (data.lang !== undefined) {
    if (typeof data.lang !== 'string' || data.lang.length < 2 || data.lang.length > 8) {
      errors.push({ field: 'lang', reason: 'Must be a valid language code (2-8 characters)' });
    }
  }

  if (!data.versionModel) {
    errors.push({ field: 'versionModel', reason: 'Field is required' });
  } else if (typeof data.versionModel !== 'string') {
    errors.push({ field: 'versionModel', reason: 'Must be a string' });
  }

  if (data.topRelatedConditions) {
    if (!Array.isArray(data.topRelatedConditions)) {
      errors.push({ field: 'topRelatedConditions', reason: 'Must be an array' });
    } else {
      data.topRelatedConditions.forEach((condition, index) => {
        if (!condition || typeof condition !== 'object') {
          errors.push({ field: `topRelatedConditions[${index}]`, reason: 'Must be an object' });
        } else if (!condition.name || typeof condition.name !== 'string') {
          errors.push({ field: `topRelatedConditions[${index}].name`, reason: 'Must be a string' });
        } else if (condition.name.length > 200) {
          errors.push({ field: `topRelatedConditions[${index}].name`, reason: 'Must not exceed 200 characters' });
        }
      });
    }
  }

  // `value` no se persiste ni llega a ningún LLM (solo se guarda la estadística del voto),
  // así que no hay filtro de "contenido sospechoso": solo rechazaba casos clínicos legítimos
  // que contenían, por ejemplo, "user:" o "{{ }}".
  return errors;
}

function sanitizeOpinionData(data) {
  return {
    ...data,
    value: typeof data.value === 'string'
      ? data.value
        .replace(/[<>]/g, '')
        .replace(/(\{|\}|\||\\)/g, '')
        .replace(/prompt:|system:|assistant:|user:/gi, '')
        .slice(0, OPINION_VALUE_MAX_LENGTH)
        .trim()
      : '',
    myuuid: typeof data.myuuid === 'string' ? data.myuuid.trim() : '',
    lang: data.lang ? String(data.lang).trim().toLowerCase() : 'en',
    topRelatedConditions: Array.isArray(data.topRelatedConditions)
      ? data.topRelatedConditions.map(condition => ({
        ...condition,
        name: typeof condition.name === 'string'
          ? condition.name
            .replace(/[<>]/g, '')
            .replace(/(\{|\}|\||\\)/g, '')
            .trim()
          : ''
      }))
      : [],
    versionModel: typeof data.versionModel === 'string' ? data.versionModel.trim() : 'unknown'
  };
}

async function opinion(req, res) {
  // Fuera del try: el catch también los necesita (antes daba ReferenceError al loguear el fallo).
  const subscriptionId = getHeader(req, 'x-subscription-id');
  const tenantId = getHeader(req, 'X-Tenant-Id');
  // Nunca el body entero: lleva el caso clínico. Solo metadatos de trazabilidad.
  const trace = { myuuid: req.body?.myuuid || 'unknown', endpoint: 'opinion' };

  try {
    // Validar que al menos uno de los dos headers esté presente
    // APIM convierte Ocp-Apim-Subscription-Key a x-subscription-id, tenants envían X-Tenant-Id
    if (!tenantId && !subscriptionId) {
      insights.error({
        message: "Missing required headers: at least one of X-Tenant-Id or Ocp-Apim-Subscription-Key is required",
        endpoint: 'opinion'
      }, trace);
      return res.status(400).send({
        result: "error",
        message: "Missing required headers: at least one of X-Tenant-Id or Ocp-Apim-Subscription-Key is required"
      });
    }

    const validationErrors = validateOpinionData(req.body);
    if (validationErrors.length > 0) {
      insights.error({
        message: "Invalid request format or content",
        errors: validationErrors,
        tenantId: tenantId,
        subscriptionId: subscriptionId
      }, trace);
      return res.status(400).send({
        result: "error",
        message: "Invalid request format",
        details: validationErrors
      });
    }

    // Sanitizar los datos
    const sanitizedData = sanitizeOpinionData(req.body);
    // Un voto sobre resultados del modo avanzado se guarda con el modelo avanzado en uso, para
    // medir si convence más que Sol; cualquier otro valor queda en el modelo por defecto
    sanitizedData.versionModel = isAdvancedModelKey(sanitizedData.versionModel)
      ? ADVANCED_DIAGNOSE_MODEL
      : resolveDiagnoseModel(sanitizedData.versionModel);
    sanitizedData.version = req.body.version || 'unknown';
    sanitizedData.tenantId = tenantId;
    sanitizedData.subscriptionId = subscriptionId;

    // Guardar SIEMPRE la estadística (sin value)
    const stats = new OpinionStats({
      myuuid: sanitizedData.myuuid,
      lang: sanitizedData.lang,
      vote: sanitizedData.vote,
      version: sanitizedData.version,
      topRelatedConditions: sanitizedData.topRelatedConditions,
      versionModel: sanitizedData.versionModel,
      fileNames: sanitizedData.fileNames,
      tenantId: tenantId,
      subscriptionId: subscriptionId,
      isBetaPage: sanitizedData.isBetaPage || false
    });
    await stats.save();

    res.status(200).send({ send: true })
  } catch (e) {
    let infoError = {
      error: e,
      tenantId: tenantId,
      operation: 'opinion',
      subscriptionId: subscriptionId
    }

    insights.error(infoError, trace);
    console.error("[ERROR] opinion responded with status: " + e)
    let lang = req.body.lang ? req.body.lang : 'en';
    // Sin req.body.value: es el caso clínico, y el correo no es sitio para él
    serviceEmail.sendMailError(lang, { operation: 'opinion', myuuid: trace.myuuid, tenantId, subscriptionId }, errorSummary(e))
      .then(response => { })
      .catch(response => {
        insights.error(response);
        console.log('Fail sending email');
      })
    res.status(500).send('error')
  }
}

module.exports = {
  opinion,
  validateOpinionData,
  sanitizeOpinionData
}; 