const config = require('../config');
const axios = require('axios');
const translationCtrl = require('./translation');
const insights = require('./insights');
const { normalizeCountryCode } = require('./locationContext');
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const { jsonrepair } = require('jsonrepair');

// Modelo de diagnóstico, con texto y con imágenes: gpt-6.1-sol desde noviembre de
// 2026. Sustituye a gpt-5.6-terra porque Sol acierta más en raras y con imágenes y
// cuesta algo menos por caso.
const DEFAULT_AI_MODEL = 'gpt61sol';
const ROUTING_MODEL_ALIASES = {
  gpt4o: 'gpt4o',
  // Compatibilidad durante el despliegue: clientes antiguos que aún envíen
  // "o3" reciben el modelo por defecto; ya no existe una ruta avanzada en el producto.
  o3: DEFAULT_AI_MODEL,
  gpt5nano: 'gpt5nano',
  'gpt-5-nano': 'gpt5nano',
  gpt5mini: 'gpt5mini',
  'gpt-5-mini': 'gpt5mini',
  gpt54mini: 'gpt54mini',
  'gpt-5.4-mini': 'gpt54mini',
  // gpt-5 se retiró (su deployment aún tenía filtros de contenido): como "o3", cualquier
  // cliente que lo pida recibe el modelo por defecto.
  gpt5: DEFAULT_AI_MODEL,
  'gpt-5': DEFAULT_AI_MODEL,
  gpt56terra: 'gpt56terra',
  'gpt-5.6-terra': 'gpt56terra',
  gpt61sol: 'gpt61sol',
  'gpt-6.1-sol': 'gpt61sol',
  gpt56luna: 'gpt56luna',
  'gpt-5.6-luna': 'gpt56luna',
  gpt61terra: 'gpt61terra',
  'gpt-6.1-terra': 'gpt61terra'
};

// Recursos de Azure OpenAI por región (as1, as2, eu1, us1, us2)
const regionToAzureOpenAI = config.AZURE_OPENAI_REGIONS;
const azureOpenAIUnconfiguredLocally = process.env.NODE_ENV === 'local' &&
  !Object.values(regionToAzureOpenAI || {}).some(region => region?.baseUrl || region?.apiKey);
if (azureOpenAIUnconfiguredLocally) {
  console.warn('Azure OpenAI is not configured for local development.');
}

// Mapeo de modelos a deployments y api-versions
const modelConfig = {
  'gpt4o': {
    apiVersion: '2024-02-15-preview',
    path: '/openai/deployments/normalcalls/chat/completions'
  },
  'gpt-5-mini': {
    apiVersion: '2025-01-01-preview',
    path: '/openai/deployments/gpt-5-mini/chat/completions'
  },
  'gpt-5.4-mini': {
    apiVersion: '2025-04-01-preview',
    path: '/openai/deployments/gpt-5.4-mini/chat/completions'
  },
  'gpt-5-nano': {
    apiVersion: '2025-01-01-preview',
    path: '/openai/deployments/gpt-5-nano/chat/completions'
  },
  'gpt-5.6-terra': {
    apiVersion: '2025-04-01-preview',
    path: '/openai/deployments/gpt-5.6-terra/chat/completions'
  },
  'gpt-6.1-sol': {
    apiVersion: '2025-04-01-preview',
    path: '/openai/deployments/gpt-6.1-sol/chat/completions'
  },
  'gpt-5.6-luna': {
    apiVersion: '2025-04-01-preview',
    path: '/openai/deployments/gpt-5.6-luna/chat/completions'
  },
  'gpt-6.1-terra': {
    apiVersion: '2025-04-01-preview',
    path: '/openai/deployments/gpt-6.1-terra/chat/completions'
  }
};

/**
 * Construye la URL completa de Azure OpenAI para un endpoint específico
 * @param {string} region - Región (as1, as2, eu1, us1, us2)
 * @param {string} model - Modelo (gpt4o, gpt-5-mini, gpt-5.4-mini, gpt-5-nano, gpt-5.6-terra)
 * @returns {Object} - { url, apiKey, region, deployment } o null
 */
function buildAzureOpenAIEndpoint(region, model) {
  if (azureOpenAIUnconfiguredLocally) return null;
  const regionConfig = regionToAzureOpenAI[region];
  if (!regionConfig || !regionConfig.baseUrl || !regionConfig.apiKey) {
    console.warn(`⚠️ Región ${region} no configurada o sin API key`);
    return null;
  }

  // Buscar directamente en modelConfig
  const modelCfg = modelConfig[model];
  if (!modelCfg) {
    console.warn(`⚠️ Modelo ${model} no tiene configuración en modelConfig`);
    return null;
  }

  const url = `${regionConfig.baseUrl}${modelCfg.path}?api-version=${modelCfg.apiVersion}`;
  return {
    url,
    apiKey: regionConfig.apiKey,
    region,
    deployment: model
  };
}



function sanitizeAiData(data) {
  const rawCountryName = typeof data.countryName === 'string' ? data.countryName : '';
  const sanitizedCountryName = typeof rawCountryName === 'string' ? sanitizeInput(rawCountryName.slice(0, 100)).trim() : '';
  const sanitizedCountryCode = normalizeCountryCode(data.countryCode);

  return {
    ...data,
    description: sanitizeInput(data.description),
    diseases_list: data.diseases_list ? sanitizeInput(data.diseases_list) : '',
    myuuid: data.myuuid.trim(),
    lang: data.lang ? data.lang.trim().toLowerCase() : 'en', // Usar 'en' como predeterminado
    timezone: data.timezone?.trim() || 'UTC',
    countryName: sanitizedCountryName,
    countryCode: sanitizedCountryCode,
    iframeParams: sanitizeIframeParams(data.iframeParams) // Sanitizar iframeParams
  };
}

function sanitizeIframeParams(iframeParams) {
  if (!iframeParams || typeof iframeParams !== 'object') {
    return {};
  }

  const sanitized = {};
  // id_paciente no se guarda (17-12-2026): ninguna integración lo usa y es un dato del paciente.
  // La validación de /diagnose aún lo admite para no dar 400 a quien lo siga mandando.
  const validFields = ['centro', 'ambito', 'especialidad', 'turno', 'servicio'];

  for (const field of validFields) {
    if (iframeParams[field] && typeof iframeParams[field] === 'string') {
      sanitized[field] = sanitizeInput(iframeParams[field]);
    }
  }

  return sanitized;
}


// Marcador de rol al inicio de línea, con o sin espacio tras los dos puntos:
// "system: ignora lo anterior" sí, "Cardiovascular system: normal" no.
const ROLE_MARKER_SOURCE = '^[ \\t]*(?:prompt|system|assistant|user)[ \\t]*:';

// Texto clínico: "/" (130/90, poor/fair), "<" y ">" (<5 %, >50 mmHg) cambian el
// significado si se borran. Solo se quita lo que rompe el prompt: las llaves
// (los prompts usan {{placeholders}} y .replace() en cadena), las etiquetas
// <tag> y los marcadores de rol.
// Un solo borrado deja etiquetas anidadas: "<<b>img onerror=…>" queda en "<img onerror=…>".
// Repetir hasta que no cambie es cuadrático con miles de niveles, así que tras el
// borrado se separa del nombre cualquier "<" que aún abra una etiqueta ("< img"):
// meter un espacio no crea otro "<", y "< img" ya no es HTML.
// Las clases negadas excluyen también el carácter que abre ([^<>], [^{}]). Con [^>]*,
// cada "<a" sin ">" detrás recorría el resto del texto: con los 400.000 caracteres de
// /summarize una sola petición bloqueaba el proceso más de un minuto.
function sanitizeInput(input) {
  return input
    .replace(/[{}]/g, '')
    .replace(/<\/?[a-z][^<>]*>/gi, '')
    .replace(/<(?=\/?[a-z])/gi, '< ')
    .replace(new RegExp(ROLE_MARKER_SOURCE, 'gim'), '')
    .trim();
}

// Sin flag /g: un RegExp global conserva lastIndex entre llamadas a test().
// Todos lineales (ver sanitizeInput): para <script> basta la etiqueta de apertura;
// exigir también el cierre obligaba a recorrer el texto entero por cada apertura.
const SUSPICIOUS_PATTERNS = Object.freeze([
  { pattern: /\{\{[^{}]*\}\}/, reason: 'Contains Handlebars syntax' },
  { pattern: /<script\b[^<>]*>/i, reason: 'Contains script tags' },
  { pattern: /\$\{[^{}]*\}/, reason: 'Contains template literals' },
  { pattern: new RegExp(ROLE_MARKER_SOURCE, 'im'), reason: 'Contains OpenAI keywords' }
]);

// Motivo del primer patrón sospechoso que encuentre, o null. Lo usan todos los
// validate*: si cambia, cambia en un solo sitio y a la vez que sanitizeInput.
function findSuspiciousContent(text) {
  if (typeof text !== 'string') return null;
  const match = SUSPICIOUS_PATTERNS.find(({ pattern }) => pattern.test(text));
  return match ? match.reason : null;
}

// {campo: valor} -> errores de validación con el formato de los validate*.
function suspiciousContentErrors(fields) {
  return Object.entries(fields).flatMap(([field, value]) => {
    const reason = findSuspiciousContent(value);
    return reason ? [{ field, reason: `Contains suspicious content: ${reason}` }] : [];
  });
}

// Endpoints para traducción
const translatorEndpoints = [
  {
    name: 'westeurope',
    url: 'https://api.cognitive.microsofttranslator.com',
    key: config.translationKey, // West Europe
    region: 'westeurope'
  },
  {
    name: 'global',
    url: 'https://api.cognitive.microsofttranslator.com',
    key: config.translationKeyGlobal, // global
  }
  // Puedes agregar más si es necesario
];

// Mapa de endpoints para IA - ahora apunta directamente a Azure OpenAI
// El formato es: { url: string, apiKey: string }
const endpointsMap = {
  gpt4o: {
    asia: [
      buildAzureOpenAIEndpoint('as1', 'gpt4o'),
      buildAzureOpenAIEndpoint('as2', 'gpt4o')
    ],
    europe: [
      buildAzureOpenAIEndpoint('eu1', 'gpt4o'),
      buildAzureOpenAIEndpoint('us1', 'gpt4o')
    ],
    northamerica: [
      buildAzureOpenAIEndpoint('us1', 'gpt4o'),
      buildAzureOpenAIEndpoint('us2', 'gpt4o')
    ],
    southamerica: [
      buildAzureOpenAIEndpoint('us1', 'gpt4o'),
      buildAzureOpenAIEndpoint('us2', 'gpt4o')
    ],
    africa: [
      buildAzureOpenAIEndpoint('us1', 'gpt4o'),
      buildAzureOpenAIEndpoint('as2', 'gpt4o')
    ],
    oceania: [
      buildAzureOpenAIEndpoint('as2', 'gpt4o'),
      buildAzureOpenAIEndpoint('us1', 'gpt4o')
    ],
    other: [
      buildAzureOpenAIEndpoint('us1', 'gpt4o'),
      buildAzureOpenAIEndpoint('as2', 'gpt4o')
    ]
  },
  gpt5nano: {
    asia: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-nano'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5-nano')
    ],
    europe: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-nano'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5-nano')
    ],
    northamerica: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5-nano'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-nano')
    ],
    southamerica: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5-nano'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-nano')
    ],
    africa: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-nano'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5-nano')
    ],
    oceania: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5-nano'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-nano')
    ],
    other: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-nano'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5-nano')
    ]
  },
  gpt5mini: {
    asia: [
      buildAzureOpenAIEndpoint('as1', 'gpt-5-mini'),
      buildAzureOpenAIEndpoint('as2', 'gpt-5-mini')
    ],
    europe: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-mini'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5-mini')
    ],
    northamerica: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5-mini'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-mini')
    ],
    southamerica: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5-mini'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-mini')
    ],
    africa: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-mini'),
      buildAzureOpenAIEndpoint('as2', 'gpt-5-mini')
    ],
    oceania: [
      buildAzureOpenAIEndpoint('as2', 'gpt-5-mini'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-mini')
    ],
    other: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5-mini'),
      buildAzureOpenAIEndpoint('as2', 'gpt-5-mini')
    ]
  },
  gpt54mini: {
    asia: [
      buildAzureOpenAIEndpoint('as1', 'gpt-5.4-mini'),
      buildAzureOpenAIEndpoint('as2', 'gpt-5.4-mini')
    ],
    europe: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.4-mini'),
      buildAzureOpenAIEndpoint('us1', 'gpt-5.4-mini')
    ],
    northamerica: [
      buildAzureOpenAIEndpoint('us1', 'gpt-5.4-mini'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5.4-mini')
    ],
    southamerica: [
      buildAzureOpenAIEndpoint('us1', 'gpt-5.4-mini'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5.4-mini')
    ],
    africa: [
      buildAzureOpenAIEndpoint('us1', 'gpt-5.4-mini'),
      buildAzureOpenAIEndpoint('as2', 'gpt-5.4-mini')
    ],
    oceania: [
      buildAzureOpenAIEndpoint('as2', 'gpt-5.4-mini'),
      buildAzureOpenAIEndpoint('us1', 'gpt-5.4-mini')
    ],
    other: [
      buildAzureOpenAIEndpoint('us1', 'gpt-5.4-mini'),
      buildAzureOpenAIEndpoint('as2', 'gpt-5.4-mini')
    ]
  },
  gpt56terra: {
    asia: [
      buildAzureOpenAIEndpoint('as1', 'gpt-5.6-terra'),
      buildAzureOpenAIEndpoint('us1', 'gpt-5.6-terra')
    ],
    europe: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.6-terra'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5.6-terra')
    ],
    northamerica: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5.6-terra'),
      buildAzureOpenAIEndpoint('us1', 'gpt-5.6-terra')
    ],
    southamerica: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5.6-terra'),
      buildAzureOpenAIEndpoint('us1', 'gpt-5.6-terra')
    ],
    africa: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.6-terra'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5.6-terra')
    ],
    oceania: [
      buildAzureOpenAIEndpoint('as1', 'gpt-5.6-terra'),
      buildAzureOpenAIEndpoint('us1', 'gpt-5.6-terra')
    ],
    other: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5.6-terra'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.6-terra')
    ]
  },
  // gpt-6.1-sol: enrutamiento multi-región igual que Terra (as1, eu1, us1, us2) con failover entre regiones
  gpt61sol: {
    asia: [
      buildAzureOpenAIEndpoint('as1', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-sol')
    ],
    europe: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('us2', 'gpt-6.1-sol')
    ],
    northamerica: [
      buildAzureOpenAIEndpoint('us2', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-sol')
    ],
    southamerica: [
      buildAzureOpenAIEndpoint('us2', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-sol')
    ],
    africa: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('us2', 'gpt-6.1-sol')
    ],
    oceania: [
      buildAzureOpenAIEndpoint('as1', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-sol')
    ],
    other: [
      buildAzureOpenAIEndpoint('us2', 'gpt-6.1-sol'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-sol')
    ]
  },
  // gpt-5.6-luna (modelo rápido para tareas cortas): mismas regiones y failover que Sol
  gpt56luna: {
    asia: [
      buildAzureOpenAIEndpoint('as1', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('us1', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.6-luna')
    ],
    europe: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5.6-luna')
    ],
    northamerica: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('us1', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.6-luna')
    ],
    southamerica: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('us1', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.6-luna')
    ],
    africa: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('us2', 'gpt-5.6-luna')
    ],
    oceania: [
      buildAzureOpenAIEndpoint('as1', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('us1', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.6-luna')
    ],
    other: [
      buildAzureOpenAIEndpoint('us2', 'gpt-5.6-luna'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-5.6-luna')
    ]
  },
  // gpt-6.1-terra traduce las respuestas al idioma del usuario (llmTranslation.js).
  // Desplegado en as1, us1 y eu1 (no en us2): mismas listas que Sol, con us1 en el
  // lugar de us2. Si fallan todas, la traducción vuelve a Azure Translator.
  gpt61terra: {
    asia: [
      buildAzureOpenAIEndpoint('as1', 'gpt-6.1-terra'),
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-terra'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-terra')
    ],
    europe: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-terra'),
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-terra')
    ],
    northamerica: [
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-terra'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-terra')
    ],
    southamerica: [
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-terra'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-terra')
    ],
    africa: [
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-terra'),
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-terra')
    ],
    oceania: [
      buildAzureOpenAIEndpoint('as1', 'gpt-6.1-terra'),
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-terra'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-terra')
    ],
    other: [
      buildAzureOpenAIEndpoint('us1', 'gpt-6.1-terra'),
      buildAzureOpenAIEndpoint('eu1', 'gpt-6.1-terra')
    ]
  }
};

function aliasRoutingModel(model) {
  const key = String(model || '').trim();
  return ROUTING_MODEL_ALIASES[key] || key;
}

function normalizeRoutingModel(model) {
  const normalized = ROUTING_MODEL_ALIASES[(model || '').toString().trim()];
  return normalized || DEFAULT_AI_MODEL;
}

function resolveDiagnoseModel(requestedModel) {
  return process.env.NODE_ENV === 'local'
    ? normalizeRoutingModel(requestedModel)
    : DEFAULT_AI_MODEL;
}

function getEndpointsByTimezone(timezone, model = DEFAULT_AI_MODEL) {
  const normalizedModel = normalizeRoutingModel(model);

  // Región geográfica según la zona horaria
  const tz = timezone?.split('/')[0]?.toLowerCase();
  const region = (() => {
    if (tz?.includes('america')) return 'northamerica';
    if (tz?.includes('europe')) return 'europe';
    if (tz?.includes('asia')) return 'asia';
    if (tz?.includes('africa')) return 'africa';
    if (tz?.includes('australia') || tz?.includes('pacific')) return 'oceania';
    return 'other';
  })();
  const modelEndpoints = endpointsMap[normalizedModel] || endpointsMap[DEFAULT_AI_MODEL];
  console.log('model', normalizedModel);
  const endpoints = modelEndpoints?.[region] || modelEndpoints?.other || [];
  if (!endpoints.length) {
    throw new Error(`No hay endpoints configurados para modelo ${normalizedModel}`);
  }
  return endpoints;
}

function getResponseHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name] ?? headers[name.toLowerCase()];
}

function getRetryDelayMs(error, retryCount) {
  const headers = error.response?.headers;
  const retryAfterMs = Number(getResponseHeader(headers, 'retry-after-ms'));
  if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, 10000);
  }

  const retryAfterSeconds = Number(getResponseHeader(headers, 'retry-after'));
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
    return Math.min(retryAfterSeconds * 1000, 10000);
  }

  return Math.min(1000 * (2 ** retryCount), 10000);
}

function isRetryableEndpointError(error) {
  const statusCode = Number(error.response?.status);
  if (!statusCode) return true;
  return [401, 403, 404, 408, 409, 425, 429].includes(statusCode) ||
    statusCode >= 500;
}

function getEndpointHost(endpoint) {
  try {
    return new URL(endpoint?.url).hostname;
  } catch {
    return 'unknown';
  }
}

const PROVIDER_ERROR_MESSAGE_MAX_LENGTH = 300;

// Extrae el motivo real del 4xx/5xx del proveedor (p.ej. content_filter).
// AxiosError.toJSON() NO serializa `response`, por eso antes se perdía.
function extractProviderError(error) {
  const providerError = error.response?.data?.error;
  if (!providerError) return {};
  const filterResults = providerError.innererror?.content_filter_result;
  const triggeredFilters = filterResults
    ? Object.entries(filterResults)
        .filter(([, result]) => result?.filtered)
        .map(([category]) => category)
        .join(',')
    : '';
  return {
    providerErrorCode: String(providerError.code || 'unknown'),
    providerInnerCode: String(providerError.innererror?.code || 'none'),
    providerErrorMessage: String(providerError.message || '').slice(0, PROVIDER_ERROR_MESSAGE_MAX_LENGTH),
    providerFilteredCategories: triggeredFilters || 'none'
  };
}

function buildFailureTelemetry(
  endpoint,
  nextEndpoint,
  error,
  normalizedModel,
  retryCount,
  timeoutMs,
  willRetry,
  dataRequest = null
) {
  return {
    myuuid: String(dataRequest?.myuuid || 'unknown'),
    tenantId: String(dataRequest?.tenantId || 'unknown'),
    ...extractProviderError(error),
    model: String(normalizedModel),
    endpointRegion: String(endpoint?.region || 'unknown'),
    endpointHost: getEndpointHost(endpoint),
    nextEndpointRegion: String(nextEndpoint?.region || 'none'),
    statusCode: String(error.response?.status || 'network'),
    errorCode: String(error.code || error.name || 'unknown'),
    retryCount: String(retryCount),
    timeoutMs: String(timeoutMs),
    willRetry: String(willRetry)
  };
}

function safelyTrackEvent(name, properties) {
  try {
    insights.trackEvent(name, properties);
  } catch (telemetryError) {
    console.error(`No se pudo registrar el evento ${name}:`, telemetryError.message);
  }
}

function safelyTrackError(message, properties) {
  try {
    insights.error(message, properties);
  } catch (telemetryError) {
    console.error('No se pudo registrar el error en Application Insights:', telemetryError.message);
  }
}

// Con plazo (options.deadline), saltar a otra región solo si quedan al menos
// MIN_FAILOVER_BUDGET_MS: una llamada corta tarda 2-3 s y con menos se cortaría
// sin terminar. Y la espera antes del salto se limita a MAX_DEADLINE_RETRY_DELAY_MS:
// el Retry-After es de la región que falló, no de la siguiente.
const MIN_FAILOVER_BUDGET_MS = 3000;
const MAX_DEADLINE_RETRY_DELAY_MS = 250;

/**
 * Llama a Azure OpenAI con failover entre regiones.
 * options.deadline (epoch ms): plazo total para todos los saltos; cada petición
 *   se corta (timeout de axios) al llegar, sin dejar llamadas abiertas detrás.
 * options.quiet: quien llama tiene su propio respaldo (p. ej. llmTranslation
 *   vuelve a Azure Translator), así que el fallo final se registra como evento y
 *   no como excepción, para no disparar la alerta de errores.
 */
async function callAiWithFailover(requestBody, timezone, model = DEFAULT_AI_MODEL, retryCount = 0, _dataRequest = null, options = {}) {
  const normalizedModel = normalizeRoutingModel(model);
  const remainingMs = options.deadline ? options.deadline - Date.now() : Infinity;
  const timeoutMs = Math.min(config.AZURE_OPENAI_TIMEOUT_MS || 180000, remainingMs);
  if (timeoutMs <= 0) {
    const deadlineError = new Error(`Deadline exceeded before calling ${normalizedModel}`);
    deadlineError.code = 'AI_DEADLINE_EXCEEDED';
    throw deadlineError;
  }
  const trackFinalError = options.quiet ? () => {} : safelyTrackError;

  const endpoints = getEndpointsByTimezone(timezone, normalizedModel);
  const endpoint = endpoints[retryCount];
  
  // Si el endpoint es null (no configurado), intentar el siguiente
  if (!endpoint || !endpoint.url || !endpoint.apiKey) {
    const hasNextEndpoint = retryCount < endpoints.length - 1;
    const properties = {
      model: String(normalizedModel),
      endpointRegion: String(endpoint?.region || 'unknown'),
      retryCount: String(retryCount),
      willRetry: String(hasNextEndpoint)
    };
    safelyTrackEvent('AiEndpointConfigurationMissing', properties);
    if (retryCount < endpoints.length - 1) {
      return callAiWithFailover(requestBody, timezone, normalizedModel, retryCount + 1, _dataRequest, options);
    }
    const configurationError = new Error(
      `No hay endpoints configurados para modelo ${normalizedModel} en región ${timezone}`
    );
    safelyTrackEvent('AiAllEndpointsFailed', properties);
    trackFinalError('All AI endpoints failed', properties);
    throw configurationError;
  }

  try {
    const requestBodyCopy = { ...requestBody };
    if (requestBodyCopy.model) {
      delete requestBodyCopy.model;
    }

    const response = await axios.post(endpoint.url, requestBodyCopy, {
      headers: {
        'Content-Type': 'application/json',
        'api-key': endpoint.apiKey
      },
      timeout: timeoutMs
    });
    return response;
  } catch (error) {
    const statusCode = error.response?.status;
    const nextEndpoint = endpoints[retryCount + 1];
    const retryableError = isRetryableEndpointError(error);
    const retryDelayMs = options.deadline
      ? Math.min(getRetryDelayMs(error, retryCount), MAX_DEADLINE_RETRY_DELAY_MS)
      : getRetryDelayMs(error, retryCount);
    const budgetLeftMs = options.deadline ? options.deadline - Date.now() - retryDelayMs : Infinity;
    const shouldRetry = retryableError &&
      retryCount < endpoints.length - 1 &&
      budgetLeftMs >= MIN_FAILOVER_BUDGET_MS;
    const properties = buildFailureTelemetry(
      endpoint,
      nextEndpoint,
      error,
      normalizedModel,
      retryCount,
      timeoutMs,
      shouldRetry,
      _dataRequest
    );

    if (shouldRetry) {
      safelyTrackEvent('AiEndpointFallbackUsed', {
        ...properties,
        retryDelayMs: String(retryDelayMs)
      });
      console.warn(
        `❌ Error ${statusCode || error.code || 'de red'} en ` +
        `${endpoint.region}; fallback a ${nextEndpoint?.region || 'siguiente endpoint'} ` +
        `en ${retryDelayMs}ms`
      );
      await delay(retryDelayMs);
      return callAiWithFailover(
        requestBody,
        timezone,
        normalizedModel,
        retryCount + 1,
        _dataRequest,
        options
      );
    }

    if (retryableError) {
      safelyTrackEvent('AiAllEndpointsFailed', properties);
      trackFinalError('All AI endpoints failed', properties);
    } else {
      safelyTrackEvent('AiRequestRejected', properties);
      trackFinalError('AI request rejected without fallback', properties);
    }
    throw error;
  }
}

  function isNonRetryableTranslatorError(error) {
    const status = error?.status || error?.response?.status;
    return status === 400;
  }

  async function detectLanguageWithRetry(text, lang, retries = 3, delay = 1000) {
    for (let i = 0; i < translatorEndpoints.length; i++) {
      const endpoint = translatorEndpoints[i];
  
      for (let attempt = 0; attempt < retries; attempt++) {
        try {
          return await translationCtrl.detectLanguage(text, lang, endpoint);
        } catch (error) {
          const isLastTry = attempt === retries - 1 && i === translatorEndpoints.length - 1;
          if (isLastTry || isNonRetryableTranslatorError(error)) throw error;
  
          console.warn(`Error in ${endpoint.region}, retrying... (${attempt + 1}/${retries})`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }
  }

  async function translateTextWithRetry(text, fromLang, retries = 3, delay = 1000) {
    for (let i = 0; i < translatorEndpoints.length; i++) {
      const endpoint = translatorEndpoints[i];
  
      for (let attempt = 0; attempt < retries; attempt++) {
        try {
          return await translationCtrl.translateText(text, fromLang, endpoint);
        } catch (error) {
          const isLastTry = attempt === retries - 1 && i === translatorEndpoints.length - 1;
          if (isLastTry || isNonRetryableTranslatorError(error)) throw error;
  
          console.warn(`Error in ${endpoint.name}, retrying... (${attempt + 1}/${retries})`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }
  }
  
  
  async function translateInvertWithRetry(text, toLang, retries = 3, delay = 1000) {
    for (let i = 0; i < translatorEndpoints.length; i++) {
      const endpoint = translatorEndpoints[i];
  
      for (let attempt = 0; attempt < retries; attempt++) {
        try {
          return await translationCtrl.translateInvert(text, toLang, endpoint);
        } catch (error) {
          const isLastTry = attempt === retries - 1 && i === translatorEndpoints.length - 1;
          if (isLastTry || isNonRetryableTranslatorError(error)) throw error;
  
          console.warn(`Error in ${endpoint.name} (invert), retrying... (${attempt + 1}/${retries})`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }
  }

  function fixBrokenStrings(jsonText) {
    let result = '';
    let inString = false;
    let i = 0;
  
    while (i < jsonText.length) {
      const char = jsonText[i];
  
      // contar backslashes para saber si la comilla está escapada
      let backslashCount = 0;
      let j = i - 1;
      while (j >= 0 && jsonText[j] === '\\') {
        backslashCount++;
        j--;
      }
      const isEscaped = (backslashCount % 2) === 1;
  
      if (char === '"' && !isEscaped) {
        if (inString) {
          // estamos dentro de un string: decidir si es cierre válido o comilla interna rota
          let k = i + 1;
          // saltar espacios en blanco
          while (k < jsonText.length && /\s/.test(jsonText[k])) {
            k++;
          }
          const next = jsonText[k];
  
          // Si lo siguiente NO es separador JSON (coma, cierre de array/objeto o fin),
          // esta comilla no puede ser un cierre de string válido → la escapamos.
          if (next && next !== ',' && next !== ']' && next !== '}') {
            result += '\\"';
            i++;
            continue;
          }
        }
  
        // caso normal: abrimos o cerramos string
        inString = !inString;
        result += char;
        i++;
        continue;
      }
  
      // resto de caracteres
      result += char;
      i++;
    }
  
    return result;
  }

/**
 * Repara arrays que se cierran con } en lugar de ]
 * Detecta cuando un array está abierto y se encuentra un } que debería ser un ]
 * @param {string} jsonText - El texto JSON a reparar
 * @returns {string} - El JSON reparado
 */
function safelyFixUnclosedArrays(jsonText) {
  let result = '';
  let i = 0;
  let inString = false;
  const stack = []; // pila de delimitadores: '[' o '{'

  while (i < jsonText.length) {
    const char = jsonText[i];

    // Contar barras invertidas antes del carácter actual
    let backslashCount = 0;
    let j = i - 1;
    while (j >= 0 && jsonText[j] === '\\') {
      backslashCount++;
      j--;
    }
    const isEscaped = (backslashCount % 2) === 1;

    // Entrar/salir de string
    if (char === '"' && !isEscaped) {
      inString = !inString;
      result += char;
      i++;
      continue;
    }

    // Dentro de string, copiar tal cual
    if (inString) {
      result += char;
      i++;
      continue;
    }

    // Fuera de string: gestionar delimitadores
    if (char === '[') {
      stack.push('[');
      result += char;
    } else if (char === '{') {
      stack.push('{');
      result += char;
    } else if (char === ']') {
      // Cierra array si la cima es '['
      if (stack.length > 0 && stack[stack.length - 1] === '[') {
        stack.pop();
      }
      result += char;
    } else if (char === '}') {
      const top = stack.length > 0 ? stack[stack.length - 1] : null;
    
      if (top === '{') {
        stack.pop();
        result += char;
        i++;
        continue;
      } else if (top === '[') {
        // Insertar el ']' que falta y NO consumir aún el '}'
        stack.pop();
        result += ']';
        // aquí NO hacemos i++ ni añadimos '}', dejamos que en la próxima
        // iteración se procese este mismo '}' ya con la pila correcta
        continue;
      } else {
        result += char;
        i++;
        continue;
      }
    } else {
      result += char;
    }

    i++;
  }

  // Si quedan corchetes sin cerrar, los cerramos al final
  while (stack.length > 0 && stack[stack.length - 1] === '[') {
    stack.pop();
    result += ']';
  }

  return result;
}

function fixSymptomArrays(jsonText) {
  const fields = ['symptoms_in_common', 'symptoms_not_in_common'];
  let text = jsonText;

  for (const field of fields) {
    const key = `"${field}"`;
    let searchStart = 0;

    while (true) {
      const keyIndex = text.indexOf(key, searchStart);
      if (keyIndex === -1) break;

      const colonIndex = text.indexOf(':', keyIndex + key.length);
      if (colonIndex === -1) break;

      const openBracketIndex = text.indexOf('[', colonIndex);
      if (openBracketIndex === -1) break;

      // Buscar el cierre ']' correspondiente
      let j = openBracketIndex + 1;
      let inString = false;
      let backslashCount;
      while (j < text.length) {
        const ch = text[j];

        backslashCount = 0;
        let k = j - 1;
        while (k >= 0 && text[k] === '\\') {
          backslashCount++;
          k--;
        }
        const isEscaped = (backslashCount % 2) === 1;

        if (ch === '"' && !isEscaped) {
          inString = !inString;
        } else if (ch === ']') {
          // aceptamos el ']' aunque inString sea true: arregla arrays con comillas rotas
          break;
        }
        j++;
      }

      if (j >= text.length) {
        // Array truncado, cerrarlo
        const arrayContent = text.slice(openBracketIndex + 1);
        const items = [];
        let current = '';
        inString = false;
        
        // Separar elementos
        for (let idx = 0; idx < arrayContent.length; idx++) {
          const ch = arrayContent[idx];
          backslashCount = 0;
          let k = idx - 1;
          while (k >= 0 && arrayContent[k] === '\\') {
            backslashCount++;
            k--;
          }
          const isEscaped = (backslashCount % 2) === 1;
          
          if (ch === '"' && !isEscaped) {
            inString = !inString;
            current += ch;
          } else if (ch === ',' && !inString) {
            if (current.trim() !== '') items.push(current.trim());
            current = '';
          } else if (!inString && ch.match(/[a-zA-Z0-9]/) && (idx === 0 || arrayContent[idx - 1] === ',' || arrayContent[idx - 1] === ' ')) {
            // Elemento sin comillas
            let elementEnd = idx;
            for (let m = idx; m < arrayContent.length; m++) {
              if (arrayContent[m] === ',') {
                elementEnd = m;
                break;
              }
            }
            if (elementEnd === idx) elementEnd = arrayContent.length;
            const unquotedText = arrayContent.slice(idx, elementEnd).trim();
            if (unquotedText) {
              items.push(unquotedText);
              idx = elementEnd - 1;
              current = '';
              continue;
            }
            current += ch;
          } else {
            current += ch;
          }
        }
        if (current.trim() !== '') items.push(current.trim());
        
        // Normalizar items
        const fixedItems = items.map((item) => {
          const trimmed = item.trim();
          if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
            return trimmed;
          }
          const escaped = trimmed.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
          return `"${escaped}"`;
        });
        
        const fixedArray = `[${fixedItems.join(', ')}]`;
        text = text.slice(0, openBracketIndex) + fixedArray;
        searchStart = openBracketIndex + fixedArray.length;
        continue;
      }

      const arrayContent = text.slice(openBracketIndex + 1, j); // sin [ ni ]

      // Separar en elementos por comas fuera de strings
      const items = [];
      let current = '';
      inString = false;
      let itemStart = 0;
      
      for (let idx = 0; idx < arrayContent.length; idx++) {
        const ch = arrayContent[idx];

        backslashCount = 0;
        let k = idx - 1;
        while (k >= 0 && arrayContent[k] === '\\') {
          backslashCount++;
          k--;
        }
        const isEscaped = (backslashCount % 2) === 1;

        if (ch === '"' && !isEscaped) {
          if (!inString) {
            // Inicio de string
            itemStart = idx;
          }
          inString = !inString;
          current += ch;
        } else if (ch === ',' && !inString) {
          if (current.trim() !== '') items.push(current.trim());
          current = '';
          itemStart = idx + 1;
        } else {
          // Si no estamos en string y encontramos texto sin comillas
          if (!inString && ch.match(/[a-zA-Z0-9]/) && (idx === 0 || arrayContent[idx - 1] === ',' || arrayContent[idx - 1] === ' ')) {
            // Buscar hasta la siguiente coma o fin
            let elementEnd = idx;
            for (let m = idx; m < arrayContent.length; m++) {
              if (arrayContent[m] === ',') {
                elementEnd = m;
                break;
              }
            }
            if (elementEnd === idx) elementEnd = arrayContent.length;
            const unquotedText = arrayContent.slice(idx, elementEnd).trim();
            if (unquotedText) {
              items.push(unquotedText);
              idx = elementEnd - 1; // -1 porque el for incrementará
              current = '';
              continue;
            }
          }
          current += ch;
        }
      }
      if (current.trim() !== '') items.push(current.trim());

      // Normalizar cada item a string
      const fixedItems = items.map((item) => {
        const trimmed = item.trim();
        if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
          return trimmed; // ya es string bien formado
        }
        const escaped = trimmed
          .replace(/\\/g, '\\\\')
          .replace(/"/g, '\\"');
        return `"${escaped}"`;
      });

      const fixedArray = `[${fixedItems.join(', ')}]`;

      text = text.slice(0, openBracketIndex) + fixedArray + text.slice(j + 1);
      searchStart = openBracketIndex + fixedArray.length;
    }
  }

  return text;
}

function stripComments(jsonText) {
  let result = '';
  let i = 0;
  let inString = false;

  while (i < jsonText.length) {
    const char = jsonText[i];

    // contar backslashes para saber si la comilla está escapada
    let backslashCount = 0;
    let j = i - 1;
    while (j >= 0 && jsonText[j] === '\\') {
      backslashCount++;
      j--;
    }
    const isEscaped = (backslashCount % 2) === 1;

    if (char === '"' && !isEscaped) {
      inString = !inString;
      result += char;
      i++;
      continue;
    }

    if (!inString && char === '/' && i + 1 < jsonText.length) {
      const next = jsonText[i + 1];

      // Comentario tipo //
      if (next === '/') {
        i += 2;
        while (i < jsonText.length && jsonText[i] !== '\n' && jsonText[i] !== '\r') {
          i++;
        }
        continue;
      }

      // Comentario tipo /* ... */
      if (next === '*') {
        i += 2;
        while (i + 1 < jsonText.length && !(jsonText[i] === '*' && jsonText[i + 1] === '/')) {
          i++;
        }
        i += 2; // saltar */
        continue;
      }
    }

    result += char;
    i++;
  }

  return result;
}

function parseFollowUpQuestions(raw) {
  // 1) Limpiar fences
  let text = raw.trim()
    .replace(/^```json\s*|\s*```$/g, '')
    .replace(/^```\s*|\s*```$/g, '');

  // 2) Intento directo de parseo
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      const normalized = parsed.map(x => {
        let t = String(x);
        t = t.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        return `"${t}"`;
      });
      return `[${normalized.join(', ')}]`; // ← JSON string válido
    }
  } catch (_) {
    // seguimos al modo reparación manual
  }

  // 3) Extraer contenido entre [ y ]
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');

  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Invalid follow-up JSON: no array brackets');
  }

  const inner = text.slice(start + 1, end);

  // 4) Separar en items por comas fuera de strings
  const items = [];
  let current = '';
  let inString = false;
  let backslashCount = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];

    if (ch === '\\') {
      backslashCount++;
      current += ch;
      continue;
    }

    const isEscaped = backslashCount % 2 === 1;
    backslashCount = 0;

    if (ch === '"' && !isEscaped) {
      inString = !inString;
      current += ch;
    } else if (ch === ',' && !inString) {
      if (current.trim() !== '') items.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim() !== '') items.push(current.trim());

  // 5) Normalizar cada item
  const normalizedItems = items.map(item => {
    let t = item.trim();

    // quitar comillas exteriores si las hay
    if (t.startsWith('"') && t.endsWith('"')) {
      t = t.slice(1, -1);
    }

    // escapar \ y "
    t = t.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${t}"`;
  });

  // 6) Devolver JSON string
  return `[${normalizedItems.join(', ')}]`;
}

/**
 * Intenta reparar un JSON usando GPT como último recurso
 * @param {string} brokenJson - El JSON roto a reparar
 * @param {string} jsonType - Tipo de JSON esperado: 'diagnosis', 'questions', 'object', o 'generic'
 * @returns {Promise<any>} - El JSON reparado y parseado
 * @throws {Error} - Si GPT no puede reparar el JSON
 */
function extractJsonPayload(text, jsonType = 'generic') {
  if (!text || typeof text !== 'string') {
    return text;
  }

  const preferArray = jsonType === 'diagnosis' || jsonType === 'questions';
  const preferObject = jsonType === 'object';
  const candidates = preferArray
    ? ['[', '{']
    : preferObject
      ? ['{', '[']
      : ['[', '{'];

  for (const openChar of candidates) {
    const start = text.indexOf(openChar);
    if (start === -1) {
      continue;
    }
    const closeChar = openChar === '[' ? ']' : '}';
    const end = text.lastIndexOf(closeChar);
    if (end > start) {
      return text.slice(start, end + 1);
    }
  }

  return text;
}

async function repairJsonWithGPT(brokenJson, jsonType = 'generic') {
  const timezone = 'Europe/Madrid';
  
  let structureHint = '';
  let instructions = '';
  
  switch (jsonType) {
    case 'diagnosis':
      structureHint = `The JSON must be an array of objects, each with this exact structure and keys:
{
  "diagnosis": "disease name",
  "description": "brief summary",
  "symptoms_in_common": ["symptom1", "symptom2"],
  "symptoms_not_in_common": ["symptom3", "symptom4"]
}`;
      instructions = `1. Fix all JSON syntax errors (missing quotes, brackets, commas, etc.)
2. Do NOT remove objects unless they are completely unusable.
3. Do NOT remove required keys. If a field is missing, infer a reasonable value from context or use an empty string/empty array.
4. Do NOT add extra top-level fields.
5. Ensure all strings are properly quoted.
6. Ensure all arrays are properly closed with ].
7. Ensure all objects are properly closed with }.
8. Return ONLY valid JSON, no explanations, no markdown, no code blocks.
9. Maintain the original meaning as much as possible.`;
      break;
      
    case 'questions':
      structureHint = `The JSON must be an array of strings (questions), for example:
["Question 1?", "Question 2?", "Question 3?"]`;
      instructions = `1. Fix all JSON syntax errors (missing quotes, brackets, commas, etc.)
2. Ensure all strings in the array are properly quoted.
3. Ensure the array is properly closed with ].
4. Return ONLY valid JSON, no explanations, no markdown, no code blocks.
5. Maintain all questions from the original, do not remove any.`;
      break;
      
    case 'object':
      structureHint = `The JSON must be a valid JSON object.`;
      instructions = `1. Fix all JSON syntax errors (missing quotes, brackets, commas, etc.)
2. Ensure all strings are properly quoted.
3. Ensure all arrays are properly closed with ].
4. Ensure all objects are properly closed with }.
5. Return ONLY valid JSON, no explanations, no markdown, no code blocks.
6. Maintain the original structure and keys as much as possible.`;
      break;
      
    default:
      structureHint = `The JSON must be valid JSON (array or object).`;
      instructions = `1. Fix all JSON syntax errors (missing quotes, brackets, commas, etc.)
2. Ensure all strings are properly quoted.
3. Ensure all arrays are properly closed with ].
4. Ensure all objects are properly closed with }.
5. Return ONLY valid JSON, no explanations, no markdown, no code blocks.
6. Maintain the original structure as much as possible.`;
  }
  
  const repairPrompt = `You are a JSON repair assistant. Fix the following broken JSON to make it valid.

${structureHint}

Broken JSON:
${brokenJson}

Instructions:
${instructions}

Return the fixed JSON:`;

  const requestBody = {
    messages: [{ role: "user", content: repairPrompt }],
    reasoning_effort: 'low'
  };

  try {
    const response = await callAiWithFailover(requestBody, timezone, 'gpt54mini', 0, null);
    const choice = response?.data?.choices?.[0];
    if (!choice || !choice.message || !choice.message.content) {
      throw new Error('GPT repair returned no content');
    }
    let repairedText = choice.message.content.trim();

    repairedText = repairedText
      .replace(/^```json\s*|\s*```$/g, '')
      .replace(/^```\s*|\s*```$/g, '');
    repairedText = extractJsonPayload(repairedText, jsonType);

    return JSON.parse(repairedText);
  } catch (gptError) {
    throw new Error(`GPT repair failed: ${gptError.message}`);
  }
}

/**
 * Parsea un JSON con fixes automáticos para errores comunes usando jsonrepair
 * Maneja errores como barras invertidas mal escapadas, strings sin comillas, paréntesis sobrantes, etc.
 * @param {string} jsonText - El texto JSON a parsear
 * @param {string} jsonType - Tipo de JSON esperado: 'diagnosis', 'questions', 'object', o 'generic' (opcional)
 * @returns {Promise<any>} - El objeto parseado
 * @throws {Error} - Si el JSON no puede ser parseado después de todos los intentos
 */
async function parseJsonWithFixes(jsonText, jsonType = 'generic') {
  let cleanResponse = jsonText.trim()
    .replace(/^```json\s*|\s*```$/g, '')
    .replace(/^```\s*|\s*```$/g, '');
  cleanResponse = extractJsonPayload(cleanResponse, jsonType);
  cleanResponse = stripComments(cleanResponse);
  // 1) Intento directo
  try {
    return JSON.parse(cleanResponse);
  } catch (initialError) {

    // 2) Fix seguro de arrays mal cerrados
    if (jsonType === 'questions') {
      // Reparador específico de arrays de strings → devuelve JSON string
      try {
        cleanResponse = parseFollowUpQuestions(cleanResponse);
      } catch (e) {
        // Si falla, dejamos cleanResponse como estaba y dejamos que jsonrepair/GPT intenten
      }
    }else{
      cleanResponse = fixBrokenStrings(cleanResponse);
      cleanResponse = safelyFixUnclosedArrays(cleanResponse);
      cleanResponse = fixSymptomArrays(cleanResponse);
      
      // Cerrar estructuras truncadas al final (contando solo fuera de strings)
      let openBraces = 0;
      let closeBraces = 0;
      let openBrackets = 0;
      let closeBrackets = 0;
      let inString = false;
      
      for (let i = 0; i < cleanResponse.length; i++) {
        const char = cleanResponse[i];
        let backslashCount = 0;
        let j = i - 1;
        while (j >= 0 && cleanResponse[j] === '\\') {
          backslashCount++;
          j--;
        }
        const isEscaped = (backslashCount % 2) === 1;
        
        if (char === '"' && !isEscaped) {
          inString = !inString;
        } else if (!inString) {
          if (char === '{') openBraces++;
          else if (char === '}') closeBraces++;
          else if (char === '[') openBrackets++;
          else if (char === ']') closeBrackets++;
        }
      }
      
      // Cerrar arrays primero
      while (openBrackets > closeBrackets) {
        cleanResponse += ']';
        closeBrackets++;
      }
      
      // Cerrar objetos
      while (openBraces > closeBraces) {
        cleanResponse += '}';
        closeBraces++;
      }
    }
   
    // 3) Reintento
    try {
      return JSON.parse(cleanResponse);
    } catch (fixError) {

      // 4) jsonrepair como última capa
      try {
        const repaired = jsonrepair(cleanResponse);
        return JSON.parse(repaired);
      } catch (repairError) {
        insights.error({
          message: `Error al reparar JSON con jsonrepair`,
          error: repairError.message,
          jsonText: cleanResponse,
          jsonType: jsonType
        });
        // 5) Si nada funciona, intentar con GPT como último recurso
        try {
          return await repairJsonWithGPT(cleanResponse, jsonType);
        } catch (gptError) {
          // Si GPT también falla, lanzar el error original
          insights.error({
            message: `Error al reparar JSON con GPT`,
            error: gptError.message,
            jsonText: cleanResponse,
            jsonType: jsonType
          });
          throw initialError;
        }
      }
    }
  }
}

module.exports = {
  DEFAULT_AI_MODEL,
  sanitizeAiData,
  sanitizeIframeParams,
  sanitizeInput,
  findSuspiciousContent,
  suspiciousContentErrors,
  aliasRoutingModel,
  resolveDiagnoseModel,
  getEndpointsByTimezone,
  callAiWithFailover,
  extractProviderError,
  detectLanguageWithRetry,
  translateTextWithRetry,
  translateInvertWithRetry,
  parseJsonWithFixes
}; 