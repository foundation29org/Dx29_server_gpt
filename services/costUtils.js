const { encodingForModel } = require("js-tiktoken");
// Utilidades para cálculo y formato de costes de IA

// Precios por 1K tokens (en USD) - actualizados según OpenAI pricing
const PRICING = {
  gpt4o: {
    input: 0.0025,    // $2.50 per 1M tokens
    output: 0.01      // $10.00 per 1M tokens
  },
  o3: {
    input: 0.002,     // $2 per 1M tokens  
    output: 0.008      // $8 per 1M tokens
  },
  sonar: {
    input: 0.001,     // $1 per 1M tokens
    output: 0.001,    // $1 per 1M tokens
    request: 0.005    // $0.005 per request (Low context: $5 per 1K requests)
  },
  'sonar-reasoning-pro': {
    input: 0.002,     // $2 per 1M tokens
    output: 0.008,    // $8 per 1M tokens
    request: 0.01    // $0.01 per request (medium context: $10 per 1K requests)
  },
  'sonar-pro': {
    input: 0.003,     // $3 per 1M tokens
    output: 0.015,    // $15 per 1M tokens
    request: 0.01    // $0.01 per request (medium context: $10 per 1K requests)
  },
  gpt5nano: {
    input: 0.00005,    // $0.05 per 1M tokens
    output: 0.0004,    // $0.40 per 1M tokens
  },
  gpt5mini: {
    input: 0.00025,    // $0.25 per 1M tokens
    output: 0.0020,    // $2.00 per 1M tokens
  },
  gpt54mini: {
    input: 0.00075,    // $0.75 per 1M tokens
    output: 0.0045,    // $4.50 per 1M tokens
  },
  gpt5: {
    input: 0.0125,    // $1.25 per 1M tokens
    output: 0.0200,    // $10.00 per 1M tokens
  },
  gpt56terra: {
    input: 0.002,     // $2.00 per 1M tokens
    output: 0.012     // $12.00 per 1M tokens
  },
  gpt61sol: {
    input: 0.002,     // $2.00 per 1M tokens
    output: 0.010     // $10.00 per 1M tokens
  },
  // Modo avanzado del diagnóstico (Microsoft Foundry, precio de lista de Anthropic)
  claudeopus56: {
    input: 0.004,     // $4.00 per 1M tokens
    output: 0.020     // $20.00 per 1M tokens
  },
  // El anterior (12-nov a 23-dic-2026); se queda por si hay que volver a él
  claudefable52: {
    input: 0.008,     // $8.00 per 1M tokens
    output: 0.040     // $40.00 per 1M tokens
  },
  gpt56luna: {
    input: 0.00075,   // Temporal: misma tarifa que gpt-5.4-mini hasta confirmar la de gpt-5.6-luna
    output: 0.0045    // Temporal: misma tarifa que gpt-5.4-mini hasta confirmar la de gpt-5.6-luna
  },
  gpt61terra: {
    input: 0.0012,    // Temporal: $1.20 per 1M tokens, tarifa de Azure en Europa según terceros
    output: 0.006     // Temporal: $6.00 per 1M tokens, hasta confirmar la de gpt-6.1-terra
  },
  perplexity_search: {
    input: 0,
    output: 0,
    request: 0.005    // $5.00 per 1K requests ($0.005 per search call)
  },
  'gemini-3-pro-preview': {
    input: 0.002,      // Temporal: ajustar cuando se confirme tarifa final
    output: 0.008      // Temporal: ajustar cuando se confirme tarifa final
  },
  'gemini-3.5-flash': {
    input: 0.0005,     // $0.50 per 1M tokens
    output: 0.003      // $3.00 per 1M tokens (including thinking)
  },
  'gemini-2.5-pro': {
    input: 0.002,      // Temporal: ajustar cuando se confirme tarifa final
    output: 0.008      // Temporal: ajustar cuando se confirme tarifa final
  }
};

const PRICING_ALIASES = {
  'gpt-5-mini': 'gpt5mini',
  'gpt-5.4-mini': 'gpt54mini',
  'gpt-5-nano': 'gpt5nano',
  'gpt-5': 'gpt5',
  gpt56terra: 'gpt56terra',
  'gpt-5.6-terra': 'gpt56terra',
  gpt61sol: 'gpt61sol',
  'gpt-6.1-sol': 'gpt61sol',
  claudeopus56: 'claudeopus56',
  'claude-opus-5-6': 'claudeopus56',
  claudefable52: 'claudefable52',
  'claude-fable-5-2': 'claudefable52',
  gpt56luna: 'gpt56luna',
  'gpt-5.6-luna': 'gpt56luna',
  gpt61terra: 'gpt61terra',
  'gpt-6.1-terra': 'gpt61terra',
  'perplexity-search': 'perplexity_search',
  perplexity_search: 'perplexity_search'
};

function calculatePrice(usage, model = 'gpt54mini') {
  // Compatibilidad con o3 y gpt-4o
  const promptTokens = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? usage.output_tokens ?? 0;
  const totalTokens = usage.total_tokens ?? (promptTokens + completionTokens);

  const normalizedModel = PRICING_ALIASES[model] || model;
  const pricing = PRICING[normalizedModel] || PRICING.gpt54mini;
  const inputCost = (promptTokens / 1000) * pricing.input;
  const outputCost = (completionTokens / 1000) * pricing.output;
  
  // Agregar request fee para Sonar, Perplexity Search o web_search tool calls
  const requestFee = usage.request_fee ?? usage.requestFee ?? pricing.request ?? 0;
  const totalCost = inputCost + outputCost + requestFee;

  return {
    inputTokens: promptTokens,
    outputTokens: completionTokens,
    totalTokens: totalTokens,
    inputCost: parseFloat(inputCost.toFixed(6)),
    outputCost: parseFloat(outputCost.toFixed(6)),
    requestFee: parseFloat(requestFee.toFixed(6)),
    totalCost: parseFloat(totalCost.toFixed(6)),
    model: normalizedModel
  };
}

// gpt-4o-transcribe factura el audio de entrada aparte del texto (prompt/idioma) y de la salida.
const TRANSCRIBE_PRICING = {
  audioInput: 0.006,  // $6.00 per 1M audio tokens
  textInput: 0.0025,  // $2.50 per 1M text tokens
  output: 0.01        // $10.00 per 1M tokens
};

function calculateTranscriptionPrice(usage = {}) {
  const inputTokens = usage.input_tokens || 0;
  const outputTokens = usage.output_tokens || 0;
  const details = usage.input_token_details || {};
  const audioTokens = details.audio_tokens ?? inputTokens;
  const textTokens = details.text_tokens ?? 0;
  const totalCost = (audioTokens / 1000) * TRANSCRIBE_PRICING.audioInput +
    (textTokens / 1000) * TRANSCRIBE_PRICING.textInput +
    (outputTokens / 1000) * TRANSCRIBE_PRICING.output;

  return {
    inputTokens,
    outputTokens,
    totalTokens: usage.total_tokens ?? (inputTokens + outputTokens),
    totalCost: parseFloat(totalCost.toFixed(6))
  };
}

// prebuilt-layout factura $10 por cada 1000 páginas ($0.01 por página).
const DOCUMENT_INTELLIGENCE_LAYOUT_USD_PER_1000_PAGES = 10;

function calculateDocumentIntelligenceCost(pages = 0) {
  const safePages = Math.max(0, Number(pages) || 0);
  const totalCost = (safePages / 1000) * DOCUMENT_INTELLIGENCE_LAYOUT_USD_PER_1000_PAGES;
  return parseFloat(totalCost.toFixed(6));
}

// Azure Translator factura $10 por millón de caracteres.
const TRANSLATOR_USD_PER_MILLION_CHARS = 10;

function calculateTranslatorCost(chars = 0) {
  return (Math.max(0, Number(chars) || 0) / 1000000) * TRANSLATOR_USD_PER_MILLION_CHARS;
}

function formatCost(cost) {
  return `$${cost.toFixed(6)}`; // Siempre en dólares con 6 decimales
}

function calculateTokens(text, model = 'gpt4o') {
    // Usar directamente el modelo para obtener el encoding correcto
    const enc = encodingForModel(model);
    return enc.encode(text).length;
  }

module.exports = {
  DOCUMENT_INTELLIGENCE_LAYOUT_USD_PER_1000_PAGES,
  calculatePrice,
  calculateTranscriptionPrice,
  calculateDocumentIntelligenceCost,
  TRANSLATOR_USD_PER_MILLION_CHARS,
  calculateTranslatorCost,
  formatCost,
  calculateTokens
}; 