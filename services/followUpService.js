const { sanitizeInput, sanitizeIframeParams, suspiciousContentErrors, callAiWithFailover, parseJsonWithFixes } = require('./aiUtils');
const { translateTexts, translateToEnglish, translateAnswersToEnglish, costStages, syncBudget, SYNC_TO_ENGLISH_TIMEOUT_MS } = require('./llmTranslation');
const { detectLanguageLocalOrAzure } = require('./languageDetect');
const { calculatePrice, formatCost } = require('./costUtils');
const CostTrackingService = require('./costTrackingService');
const serviceEmail = require('./email');
const insights = require('./insights');
const { isValidUploadId } = require('./multimodalUploadService');
const { locationContextText, resolveCountryCode } = require('./locationContext');

// Estas rutas responden en la misma petición HTTP y el proxy de la web corta a los
// 45 s: las traducciones tienen un plazo que cuenta desde que llegó la petición
// (syncBudget en llmTranslation.js)

// Si fallan gpt-6.1-terra y Azure al traducir al inglés, la petición acaba en
// error, pero lo ya gastado (la detección de idioma y el intento de traducción) se
// guarda igual, con estado de error
function saveTranslationErrorCost(operation, costTrackingData, { detectChars, detectDurationMs, detectedLanguage }, translationError) {
  const stages = [];
  if (detectChars > 0) {
    stages.push({
      name: 'detect_language',
      cost: (detectChars / 1000000) * 10,
      tokens: { input: detectChars, output: detectChars, total: detectChars },
      model: 'translation_service',
      duration: detectDurationMs,
      success: true
    });
  }
  const partial = translationError?.translationResult;
  stages.push(...(translationError?.translationStages || (partial ? costStages(partial, 'translation') : [])));
  if (!stages.length) return;
  const sumTokens = (key) => stages.reduce((total, stage) => total + (stage.tokens?.[key] || 0), 0);
  void CostTrackingService.saveCostRecordBestEffort({
    myuuid: costTrackingData.myuuid,
    tenantId: costTrackingData.tenantId,
    subscriptionId: costTrackingData.subscriptionId,
    operation,
    model: partial?.model || 'gpt61terra',
    lang: costTrackingData.lang,
    timezone: costTrackingData.timezone,
    stages,
    totalCost: stages.reduce((total, stage) => total + (stage.cost || 0), 0),
    totalTokens: { input: sumTokens('input'), output: sumTokens('output'), total: sumTokens('total') },
    description: costTrackingData.description,
    status: 'error',
    error: {
      message: translationError?.message,
      code: translationError?.code || 'TRANSLATION_ERROR',
      stage: 'translation'
    },
    iframeParams: costTrackingData.iframeParams,
    operationData: { detectedLanguage }
  }, { context: `${operation} translation error` });
}

// Un caso de solo imagen no tiene texto: la evidencia está en la subida, que
// Diagnose vuelve a leer al recalcular con las respuestas.
const NO_WRITTEN_DESCRIPTION =
  'No written description: the case was submitted as medical images, which are not shown here. Do not repeat this note in your output.';

// Cada ronda de preguntas reescribe la descripción. Sin tope, unas pocas rondas
// superan los 8000 caracteres que admiten Diagnose, follow-up y disease/info.
const UPDATED_DESCRIPTION_LENGTH_RULE =
  'Stay under 5000 characters: merge repeated or overlapping details into one statement instead of appending, but never drop a clinical fact.';

// El texto reescrito alimenta todos los diagnósticos posteriores: un síntoma
// inventado aquí se arrastra y se cita como coincidencia en cada ronda.
const INTERPRET_ANSWERS_RULE =
  'Interpret each short answer (yes, no, unsure, skipped) only in the context of its associated question.';
const NO_INFERENCE_RULE =
  'Do not infer facts that are not explicitly stated in the original description or the answers. A diagnosis or condition the author mentions (for example POTS or EDS) is not evidence of the symptoms it usually causes: never add those symptoms, or values such as blood pressure, unless stated.';
const CORRECTIONS_RULE =
  'When an answer corrects or contradicts the description, keep only the corrected fact and remove the outdated statement.';

function getHeader(req, name) {
  return req.headers[name.toLowerCase()];
}

// Only for generating questions (so they can target local exposures). Never for the
// rewrite of the description in processFollowUpAnswers: that text is stored and shown
// to the user, and would end up carrying the sentence.
function locationNoteFor(body, englishDescription) {
  return englishDescription ? locationContextText(resolveCountryCode(body?.countryCode)) : '';
}

// Trazabilidad de un 400 por validación: quién (myuuid) y cuánto midió la descripción,
// sin volcar el body (lleva el caso clínico).
function validationRejectionProperties(req, endpoint) {
  const description = req.body?.description;
  return {
    myuuid: req.body?.myuuid || 'unknown',
    endpoint,
    descriptionLength: typeof description === 'string' ? String(description.length) : 'n/a'
  };
}

function validateCaseDescription(data, errors) {
  const imageCase = isValidUploadId(data.uploadId);
  const { description } = data;
  if (imageCase && (description === undefined || description === null || description === '')) {
    return;
  }
  if (!description) {
    errors.push({ field: 'description', reason: 'Field is required' });
  } else if (typeof description !== 'string') {
    errors.push({ field: 'description', reason: 'Must be a string' });
  } else if (!imageCase && description.length < 10) {
    errors.push({ field: 'description', reason: 'Must be at least 10 characters' });
  } else if (description.length > 8000) {
    errors.push({ field: 'description', reason: 'Must not exceed 8000 characters' });
  }
}

function validateFollowUpQuestionsRequest(data) {
  const errors = [];

  if (!data || typeof data !== 'object') {
    errors.push({ field: 'request', reason: 'Request must be a JSON object' });
    return errors;
  }

  validateCaseDescription(data, errors);

  if (!data.diseases) {
    errors.push({ field: 'diseases', reason: 'Field is required' });
  } else if (typeof data.diseases !== 'string') {
    errors.push({ field: 'diseases', reason: 'Must be a string' });
  } else if (data.diseases.length < 2) {
    errors.push({ field: 'diseases', reason: 'Must be at least 2 characters' });
  } else if (data.diseases.length > 1000) {
    errors.push({ field: 'diseases', reason: 'Must not exceed 1000 characters' });
  }

  if (!data.myuuid) {
    errors.push({ field: 'myuuid', reason: 'Field is required' });
  } else if (typeof data.myuuid !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(data.myuuid)) {
    errors.push({ field: 'myuuid', reason: 'Must be a valid UUID v4' });
  }

  if (data.timezone !== undefined && data.timezone !== '' && (typeof data.timezone !== 'string' || data.timezone.length > 64)) {
    errors.push({ field: 'timezone', reason: 'Must be a string of up to 64 characters' });
  }

  if (data.lang !== undefined) {
    if (typeof data.lang !== 'string' || data.lang.length < 2 || data.lang.length > 8) {
      errors.push({ field: 'lang', reason: 'Must be a valid language code (2-8 characters)' });
    }
  }

  if (data.mode !== undefined && !['general', 'hypothesis'].includes(data.mode)) {
    errors.push({ field: 'mode', reason: 'Must be either general or hypothesis' });
  }

  // Verificar patrones sospechosos
  errors.push(...suspiciousContentErrors({ description: data.description, diseases: data.diseases }));

  return errors;
}

function sanitizeFollowUpQuestionsData(data) {
  return {
    ...data,
    description: sanitizeInput(data.description || ''),
    diseases: sanitizeInput(data.diseases),
    myuuid: data.myuuid.trim(),
    lang: data.lang ? data.lang.trim().toLowerCase() : 'en',
    mode: data.mode || 'general',
    timezone: data.timezone?.trim() || 'UTC'
  };
}

async function generateFollowUpQuestions(req, res) {
  const requestStartedAt = Date.now();
  const clientIp = req.headers['x-forwarded-for'] || req.connection.remoteAddress;
  const origin = req.get('origin');
  const header_language = req.headers['accept-language'];
  const subscriptionId = getHeader(req, 'x-subscription-id');
  const tenantId = getHeader(req, 'X-Tenant-Id');

  // Validar que al menos uno de los dos headers esté presente
  // APIM convierte Ocp-Apim-Subscription-Key a x-subscription-id, tenants envían X-Tenant-Id
  if (!tenantId && !subscriptionId) {
    insights.error({
      message: "Missing required headers: at least one of X-Tenant-Id or Ocp-Apim-Subscription-Key is required",
      headers: req.headers,
      endpoint: 'generateFollowUpQuestions'
    });
    return res.status(400).send({
      result: "error",
      message: "Missing required headers: at least one of X-Tenant-Id or Ocp-Apim-Subscription-Key is required"
    });
  }

  const requestInfo = {
    method: req.method,
    url: req.url,
    headers: req.headers,
    origin: origin,
    body: req.body,
    ip: clientIp,
    params: req.params,
    query: req.query,
    header_language: header_language,
    timezone: req.body.timezone
  };

  try {
    // Validar y sanitizar el request
    const validationErrors = validateFollowUpQuestionsRequest(req.body);
    if (validationErrors.length > 0) {
      insights.error({
        message: "Invalid request format or content for follow-up questions",
        errors: validationErrors,
        tenantId: tenantId,
        subscriptionId: subscriptionId
      }, validationRejectionProperties(req, 'generateFollowUpQuestions'));
      return res.status(400).send({
        result: "error",
        message: "Invalid request format",
        details: validationErrors
      });
    }

    const sanitizedData = sanitizeFollowUpQuestionsData(req.body);
    const { description, diseases, lang, mode, timezone } = sanitizedData;
    requestInfo.timezone = timezone;

    // Variables para cost tracking
    const costTrackingData = {
      myuuid: req.body.myuuid,
      tenantId: tenantId,
      subscriptionId: subscriptionId,
      lang: lang,
      timezone: timezone,
      description: `${description} - Follow-up questions`,
      iframeParams: sanitizeIframeParams(req.body.iframeParams)
    };
  let forwardStages = [];
  let reverseStages = [];
  let detectChars = 0;
  let detectDurationMs = 0;

    // 1. Detectar idioma y traducir a inglés si es necesario
    let englishDescription = description;
    let detectedLanguage = lang;
    let englishDiseases = diseases;

    try {
      // Si viene detectado previamente, evitar re-detectar
      const detectedHint = req.body.detectedLanguage || req.body.detectedLang;
      if (detectedHint && typeof detectedHint === 'string') {
        detectedLanguage = detectedHint.toLowerCase();
      } else if (description) {
        // Detección (Azure) — contar caracteres aparte
        const detStart = Date.now();
        const detection = await detectLanguageLocalOrAzure(description, lang);
        detectedLanguage = detection.lang;
        // Solo se imputan los caracteres que Azure factura (el detector local es gratis)
        detectChars += detection.azureCharsBilled;
        detectDurationMs = Date.now() - detStart;
      }
      if (detectedLanguage && detectedLanguage !== 'en') {
        // Descripción y lista de enfermedades en una llamada a gpt-6.1-terra, con
        // Azure de respaldo. diseases_en: el cliente ya manda los nombres en inglés
        // (diagnosis_en).
        const translateDiseases = Boolean(englishDiseases) && sanitizedData.diseases_en !== true;
        const sources = [];
        if (description) sources.push(description);
        if (translateDiseases) sources.push(diseases);
        if (sources.length) {
          const forward = await translateToEnglish(sources, detectedLanguage, {
            timezone,
            requestData: { tenantId, subscriptionId, myuuid: req.body.myuuid }
          }, syncBudget(requestStartedAt, SYNC_TO_ENGLISH_TIMEOUT_MS));
          forwardStages = costStages(forward, 'translation');
          const texts = [...forward.texts];
          if (description) englishDescription = texts.shift();
          if (translateDiseases) englishDiseases = texts.shift();
        }
      }
    } catch (translationError) {
      console.error('Translation error:', translationError.message);
      saveTranslationErrorCost('follow_up_questions', costTrackingData, { detectChars, detectDurationMs, detectedLanguage }, translationError);
      let infoErrorlang = {
        error: translationError.message,
        type: translationError.code || 'TRANSLATION_ERROR',
        detectedLanguage: detectedLanguage || 'unknown',
        model: 'follow-up',
        myuuid: req.body.myuuid
      };

      try {
        await serviceEmail.sendMailErrorGPTIP(
          lang,
          'Translation error in generateFollowUpQuestions',
          infoErrorlang,
          tenantId,
          subscriptionId
        );
      } catch (emailError) {
        console.log('Fail sending email');
        insights.error(emailError);
      }

      if (translationError.code === 'UNSUPPORTED_LANGUAGE') {
        insights.error({
          type: 'UNSUPPORTED_LANGUAGE',
          message: translationError.message,
          tenantId: tenantId,
          subscriptionId: subscriptionId,
          operation: 'generateFollowUpQuestions',
          requestInfo: requestInfo
        });

        return res.status(200).send({
          result: "unsupported_language",
          message: translationError.message
        });
      }

      // Otros errores de traducción
      insights.error({
        type: 'TRANSLATION_ERROR',
        message: translationError.message,
        tenantId: tenantId,
        subscriptionId: subscriptionId,
        operation: 'generateFollowUpQuestions',
        requestInfo: requestInfo
      });

      return res.status(500).send({
        result: "error",
        message: "An error occurred during translation"
      });
    }

    // 2. Construir el prompt para generar preguntas de seguimiento

    const locationNote = locationNoteFor(req.body, englishDescription);
    const prompt = mode === 'hypothesis' ? `
      You are a medical assistant helping to complete the clinical information needed to assess one selected diagnostic hypothesis.

      Patient description:
      "${englishDescription || NO_WRITTEN_DESCRIPTION}"
      ${locationNote}

      Selected diagnostic hypothesis:
      ${englishDiseases}

      Generate exactly 5 concise follow-up questions with the greatest value for supporting, weakening, differentiating, or confirming this hypothesis.

      Requirements:
      1. Ask only about information that is not already established in the patient description.
      2. Prioritize discriminative clinical findings, disease-specific triggers, progression, examination findings, and high-value diagnostic or genetic test results.
      3. Do not ask for more detail about an existing finding unless that detail materially changes the assessment.
      4. Make each question self-contained so a short answer such as "yes", "no", "unknown", or a test result remains meaningful when stored with the question.
      5. Ask one clinical concept per question and avoid generic demographic or administrative questions.
      6. Do not ask for personal identifiers.
      7. Use clear language suitable for a clinician or patient.

      Format your response as a JSON array of exactly 5 strings.
      Your response should be ONLY the JSON array, with no additional text or explanation.
      ` : `
      You are a medical assistant helping to gather more information from a patient before making a diagnosis. The patient has provided the following description of their symptoms:
  
      "${englishDescription || NO_WRITTEN_DESCRIPTION}"
      ${locationNote}
  
      The system has already suggested the following possible conditions: ${englishDiseases}.
      The patient indicated that none of these seem to match their experience.
  
      Please prioritize follow-up questions that would help clarify or rule out these conditions, focusing on symptoms or details that are commonly used to differentiate them.
  
      Analyze this description and generate 5–8 relevant follow-up questions to complete the patient's clinical profile.
  
      When formulating your questions, identify any critical information missing from the description, which may include:
      - Age, sex/gender, height, weight (if not already mentioned)
      - Duration and progression of symptoms
      - Severity, frequency, and triggers
      - Associated symptoms not yet mentioned
      - Relevant medical history or pre-existing conditions
      - Family history if potentially relevant
      - Current medications
      - Previous treatments tried
      - Potential risk factors or exposures (e.g. travel, smoking, occupational hazards, drug use, recent contact with sick individuals)
      - **Any red-flag signs** (confusion, significant weakness, severe pain, hypotension, etc.) if the description suggests an urgent condition
      - **Immunization status or immunosuppression** if indicated by the symptoms
  
      If the patient is a child, frame your questions as if speaking to a caregiver. Include questions about developmental milestones, immunizations, and relevant birth/early childhood history.
      Do not ask for personal identifiers such as name, address, phone number, email, or ID numbers.
  
      Your questions should:
      1. Focus first on missing demographic details (age, sex/gender) if not already provided.
      2. Gather more specific details about the symptoms mentioned, including timing, severity, triggers, and alleviating factors.
      3. Explore related or secondary symptoms that haven't been mentioned but could differentiate between conditions.
      4. Ask about relevant medical history, family history, current medications, and any treatments tried.
      5. Incorporate risk factors, exposures, and any red-flag or emergency indicators suggested by the symptoms.
      6. Be clear, concise, and easy for the patient to understand.
      7. Avoid medical jargon whenever possible.
  
      Format your response as a JSON array of strings. Example:
      ["Question 1?", "Question 2?", "Question 3?", "Question 4?", "Question 5?", "Question 6?", "Question 7?", "Question 8?"]
  
      Your response should be ONLY the JSON array, with no additional text or explanation.
      `;

    const messages = [{ role: "user", content: prompt }];
    let requestBody = {
      messages,
      temperature: 0.7,
      max_tokens: 1000,
      top_p: 1,
      frequency_penalty: 0,
      presence_penalty: 0,
    };

    // Reemplazar la llamada directa a axios con nuestra función de failover
    let dataRequest = {
      tenantId: tenantId,
      subscriptionId: subscriptionId,
      myuuid: sanitizedData.myuuid
    };
    const aiStartTime = Date.now();
    let model = 'gpt54mini';
    if(model == 'gpt54mini'){
      requestBody = {
        model: "gpt-5.4-mini",
        messages: [{ role: "user", content: prompt }],
        reasoning_effort: "low" //minimal, low, medium, high
      };
    } else if(model == 'gpt5mini'){
      requestBody = {
        model: "gpt-5-mini",
        messages: [{ role: "user", content: prompt }],
        reasoning_effort: "low" //minimal, low, medium, high
      };
    } 
    const diagnoseResponse = await callAiWithFailover(requestBody, sanitizedData.timezone, model, 0, dataRequest);
    const aiEndTime = Date.now();

    // Calcular costos y tokens para la llamada AI
    const usage = diagnoseResponse.data.usage;
    const costData = calculatePrice(usage, model);

    console.log(`💰 generateFollowUpQuestions - AI Call: $${formatCost(costData.totalCost)} (${costData.totalTokens} tokens, ${aiEndTime - aiStartTime}ms)`);

    if (!diagnoseResponse.data.choices[0].message.content) {
      insights.error({
        message: "No response from AI",
        requestInfo: requestInfo,
        response: diagnoseResponse,
        operation: 'follow-up',
        myuuid: sanitizedData.myuuid,
        tenantId: tenantId,
        subscriptionId: subscriptionId
      });

      throw new Error('Empty AI follow-up response');
    }

    // 3. Procesar la respuesta
    let questions;
    try {
      const content = diagnoseResponse.data.choices[0].message.content;
      questions = await parseJsonWithFixes(content, 'questions');

      if (!Array.isArray(questions)) {
        throw new Error('Response is not an array');
      }

      if (mode === 'hypothesis') {
        questions = questions
          .filter(question => typeof question === 'string' && question.trim().length > 0)
          .map(question => question.trim())
          .slice(0, 5);

        if (questions.length === 0) {
          throw new Error('Response contains no valid hypothesis questions');
        }
      }
    } catch (parseError) {
      insights.error({
        message: "Failed to parse follow-up questions",
        error: parseError.message,
        rawResponse: diagnoseResponse.data.choices[0].message.content,
        tenantId: tenantId,
        subscriptionId: subscriptionId,
        operation: 'generateFollowUpQuestions',
        requestInfo: requestInfo
      });

      let infoError = {
        myuuid: sanitizedData.myuuid,
        operation: 'follow-up',
        error: parseError.message,
        rawResponse: diagnoseResponse.data.choices[0].message.content,
        model: 'follow-up'
      };
      try {
        await serviceEmail.sendMailErrorGPTIP(
          sanitizedData.lang,
          'Failed to parse follow-up questions',
          JSON.stringify(infoError),
          tenantId,
          subscriptionId
        );
      } catch (emailError) {
        console.log('Fail sending email');
        insights.error(emailError);
      }
      return res.status(200).send({ result: "error" });
    }

    // 4. Traducir las preguntas al idioma original si es necesario
    if (detectedLanguage !== 'en') {
      // gpt-6.1-terra con Azure de respaldo (ver llmTranslation.js)
      const translated = await translateTexts(questions, detectedLanguage, {
        timezone: sanitizedData.timezone,
        requestData: dataRequest
      }, syncBudget(requestStartedAt));
      questions = translated.texts;
      reverseStages = costStages(translated, 'reverse_translation');
    }

    // Guardar cost tracking multi-etapa
    try {
      const stages = [];
      if (detectChars > 0) {
        const detectCost = (detectChars / 1000000) * 10;
        stages.push({
          name: 'detect_language',
          cost: detectCost,
          tokens: { input: detectChars, output: detectChars, total: detectChars },
          model: 'translation_service',
          duration: detectDurationMs,
          success: true
        });
      }
      // Traducción a inglés (gpt61terra y, si hubo respaldo, Azure)
      stages.push(...forwardStages);
      stages.push({
        name: 'ai_call',
        cost: costData.totalCost,
        tokens: { input: costData.inputTokens, output: costData.outputTokens, total: costData.totalTokens },
        model: model,
        duration: aiEndTime - aiStartTime,
        success: true
      });
      stages.push(...reverseStages);
      const totalCost = stages.reduce((s, st) => s + (st.cost || 0), 0);
      const totalTokens = {
        input: stages.reduce((s, st) => s + (st.tokens?.input || 0), 0),
        output: stages.reduce((s, st) => s + (st.tokens?.output || 0), 0),
        total: stages.reduce((s, st) => s + (st.tokens?.total || 0), 0)
      };
      const followUpCostRecord = {
        myuuid: costTrackingData.myuuid,
        tenantId: costTrackingData.tenantId,
        subscriptionId: costTrackingData.subscriptionId,
        operation: 'follow_up_questions',
        model: model,
        lang: costTrackingData.lang,
        timezone: costTrackingData.timezone,
        stages,
        totalCost,
        totalTokens,
        description: costTrackingData.description,
        status: 'success',
        iframeParams: costTrackingData.iframeParams,
        operationData: { detectedLanguage }
      };
      void CostTrackingService.saveCostRecordBestEffort(followUpCostRecord, {
        context: 'followUpQuestions final save'
      });
      // Resumen de costes
      const sumBy = (arr, key) => arr.reduce((s, x) => s + (x?.[key] || 0), 0);
      const group = (name, modelFilter) => stages.filter(s => s.name === name && (!modelFilter || modelFilter(s.model)));
      const toSummary = (arr) => ({
        cost: sumBy(arr, 'cost'),
        tokens: arr.reduce((s, x) => s + (x?.tokens?.total || 0), 0),
        duration: sumBy(arr, 'duration')
      });
      const detectAzure = toSummary(group('detect_language', m => m === 'translation_service'));
      const transAzure = toSummary(group('translation', m => m === 'translation_service'));
      const revAzure = toSummary(group('reverse_translation', m => m === 'translation_service'));
      const revLlm = toSummary(group('reverse_translation', m => m !== 'translation_service'));
      const aiCall = toSummary(group('ai_call'));
      console.log(`\n💰 RESUMEN DE COSTOS generateFollowUpQuestions:`);
      console.log(`   Detect language (Azure): $${formatCost(detectAzure.cost)} (${detectAzure.tokens} chars)`);
      console.log(`   Translation (Azure): $${formatCost(transAzure.cost)} (${transAzure.tokens} chars)`);
      console.log(`   AI Call: $${formatCost(aiCall.cost)} (${aiCall.tokens} tokens, ${aiCall.duration}ms)`);
      console.log(`   Reverse Translation (gpt-6.1-terra): $${formatCost(revLlm.cost)} (${revLlm.tokens} tokens)`);
      console.log(`   Reverse Translation (Azure): $${formatCost(revAzure.cost)} (${revAzure.tokens} chars)`);
    } catch (costError) {
      insights.error({
        message: 'Error guardando cost tracking',
        error: costError.message,
        operation: 'generateFollowUpQuestions',
        tenantId: tenantId,
        subscriptionId: subscriptionId
      });
    }

    // 6. Preparar la respuesta final
    return res.status(200).send({
      result: 'success',
      data: {
        questions: questions
      },
      detectedLang: detectedLanguage
    });

  } catch (error) {
    let infoError = {
      body: req.body,
      error: error.message,
      code: error.code,
      statusCode: error.response?.status,
      model: 'follow-up',
      myuuid: req.body.myuuid
    };
    insights.error(infoError);

    try {
      let lang = req.body.lang ? req.body.lang : 'en';
      await serviceEmail.sendMailErrorGPTIP(
        lang,
        'Error in generateFollowUpQuestions',
        error.message,
        tenantId,
        subscriptionId
      );
    } catch (emailError) {
      console.log('Fail sending email');
    }

    return res.status(500).send({ result: "error" });
  }
}

// Los prompts piden 5–8 preguntas de seguimiento (5 en el modo de hipótesis); 30 deja margen
// a la API sin abrir la puerta a cuerpos enormes que acaban en el prompt.
// Cada pregunta y cada respuesta admite 2.000 caracteres (unas 300 palabras); el cuadro de
// respuesta de la web tiene ese mismo tope (maxlength).
const MAX_FOLLOW_UP_ANSWERS = 30;
const MAX_FOLLOW_UP_TEXT = 2000;

function validateProcessFollowUpRequest(data) {
  const errors = [];

  if (!data || typeof data !== 'object') {
    errors.push({ field: 'request', reason: 'Request must be a JSON object' });
    return errors;
  }

  validateCaseDescription(data, errors);

  if (!Array.isArray(data.answers) || data.answers.length === 0) {
    errors.push({ field: 'answers', reason: 'Must be a non-empty array' });
  } else if (data.answers.length > MAX_FOLLOW_UP_ANSWERS) {
    errors.push({ field: 'answers', reason: `Must have at most ${MAX_FOLLOW_UP_ANSWERS} items` });
  } else {
    data.answers.forEach((answer, idx) => {
      if (!answer || typeof answer !== 'object') {
        errors.push({ field: `answers[${idx}]`, reason: 'Each answer must be an object' });
      } else {
        if (!answer.question || typeof answer.question !== 'string') {
          errors.push({ field: `answers[${idx}].question`, reason: 'Field is required and must be a string' });
        } else if (answer.question.length > MAX_FOLLOW_UP_TEXT) {
          errors.push({ field: `answers[${idx}].question`, reason: `Must be at most ${MAX_FOLLOW_UP_TEXT} characters` });
        }
        if (!answer.answer || typeof answer.answer !== 'string') {
          errors.push({ field: `answers[${idx}].answer`, reason: 'Field is required and must be a string' });
        } else if (answer.answer.length > MAX_FOLLOW_UP_TEXT) {
          errors.push({ field: `answers[${idx}].answer`, reason: `Must be at most ${MAX_FOLLOW_UP_TEXT} characters` });
        }
      }
    });
  }

  if (!data.myuuid) {
    errors.push({ field: 'myuuid', reason: 'Field is required' });
  } else if (typeof data.myuuid !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(data.myuuid)) {
    errors.push({ field: 'myuuid', reason: 'Must be a valid UUID v4' });
  }

  if (data.timezone !== undefined && data.timezone !== '' && (typeof data.timezone !== 'string' || data.timezone.length > 64)) {
    errors.push({ field: 'timezone', reason: 'Must be a string of up to 64 characters' });
  }

  if (data.lang !== undefined) {
    if (typeof data.lang !== 'string' || data.lang.length < 2 || data.lang.length > 8) {
      errors.push({ field: 'lang', reason: 'Must be a valid language code (2-8 characters)' });
    }
  }

  if (data.mode !== undefined && !['general', 'hypothesis'].includes(data.mode)) {
    errors.push({ field: 'mode', reason: 'Must be either general or hypothesis' });
  }

  // Verificar patrones sospechosos
  errors.push(...suspiciousContentErrors({ description: data.description }));
  if (Array.isArray(data.answers)) {
    data.answers.forEach((answer, idx) => {
      errors.push(...suspiciousContentErrors({
        [`answers[${idx}].question`]: answer?.question,
        [`answers[${idx}].answer`]: answer?.answer
      }));
    });
  }

  return errors;
}

function sanitizeProcessFollowUpData(data) {
  return {
    ...data,
    description: sanitizeInput(data.description || ''),
    answers: data.answers.map(answer => ({
      question: sanitizeInput(answer.question),
      answer: sanitizeInput(answer.answer)
    })),
    myuuid: data.myuuid.trim(),
    lang: data.lang ? data.lang.trim().toLowerCase() : 'en',
    mode: data.mode || 'general',
    timezone: data.timezone?.trim() || 'UTC'
  };
}

async function processFollowUpAnswers(req, res) {
  const requestStartedAt = Date.now();
  const clientIp = req.headers['x-forwarded-for'] || req.connection.remoteAddress;
  const origin = req.get('origin');
  const header_language = req.headers['accept-language'];
  const subscriptionId = getHeader(req, 'x-subscription-id');
  const tenantId = getHeader(req, 'X-Tenant-Id');

  // Validar que al menos uno de los dos headers esté presente
  // APIM convierte Ocp-Apim-Subscription-Key a x-subscription-id, tenants envían X-Tenant-Id
  if (!tenantId && !subscriptionId) {
    insights.error({
      message: "Missing required headers: at least one of X-Tenant-Id or Ocp-Apim-Subscription-Key is required",
      headers: req.headers,
      endpoint: 'processFollowUpAnswers'
    });
    return res.status(400).send({
      result: "error",
      message: "Missing required headers: at least one of X-Tenant-Id or Ocp-Apim-Subscription-Key is required"
    });
  }

  const requestInfo = {
    method: req.method,
    url: req.url,
    headers: req.headers,
    origin: origin,
    body: req.body,
    ip: clientIp,
    params: req.params,
    query: req.query,
    header_language: header_language,
    timezone: req.body.timezone
  };

  try {
    // Validar y sanitizar el request
    const validationErrors = validateProcessFollowUpRequest(req.body);
    if (validationErrors.length > 0) {
      insights.error({
        message: "Invalid request format or content for processing follow-up answers",
        errors: validationErrors,
        tenantId: tenantId,
        subscriptionId: subscriptionId
      }, validationRejectionProperties(req, 'processFollowUpAnswers'));
      return res.status(400).send({
        result: "error",
        message: "Invalid request format",
        details: validationErrors
      });
    }

    const sanitizedData = sanitizeProcessFollowUpData(req.body);
    const { description, answers, lang, mode, timezone } = sanitizedData;
    requestInfo.timezone = timezone;

    // Variables para cost tracking
    const costTrackingData = {
      myuuid: req.body.myuuid,
      tenantId: tenantId,
      subscriptionId: subscriptionId,
      lang: lang,
      timezone: timezone,
      description: `${description} - Process follow-up answers`,
      iframeParams: sanitizeIframeParams(req.body.iframeParams)
    };
  let forwardStages = [];
  let reverseStages = [];
  let detectChars = 0;
  let detectDurationMs = 0;

    // 1. Detectar idioma y traducir a inglés si es necesario
    let englishDescription = description;
    let detectedLanguage = lang;
    let englishAnswers = answers;
    try {
      // Si viene detectado previamente, evitar re-detectar
      const detectedHint = req.body.detectedLanguage || req.body.detectedLang;
      if (detectedHint && typeof detectedHint === 'string') {
        detectedLanguage = detectedHint.toLowerCase();
      } else if (description) {
        // Detección (Azure) — contar caracteres aparte
        const detStart = Date.now();
        const detection = await detectLanguageLocalOrAzure(description, lang);
        detectedLanguage = detection.lang;
        // Solo se imputan los caracteres que Azure factura (el detector local es gratis)
        detectChars += detection.azureCharsBilled;
        detectDurationMs = Date.now() - detStart;
      }
      if (detectedLanguage && detectedLanguage !== 'en') {
        // La descripción y las respuestas, a la vez, con gpt-6.1-terra y Azure de
        // respaldo. Las respuestas van todas en una llamada y cada una con su
        // pregunta: Azure, campo a campo, dejó algún error crítico en el 29 % de los
        // juegos de respuestas de la prueba del 6-nov («pierna» → «hombre»).
        const ctx = { timezone, requestData: { tenantId, subscriptionId, myuuid: req.body.myuuid } };
        const budget = syncBudget(requestStartedAt, SYNC_TO_ENGLISH_TIMEOUT_MS);
        const settled = await Promise.allSettled([
          description ? translateToEnglish([description], detectedLanguage, ctx, budget) : null,
          translateAnswersToEnglish(answers, detectedLanguage, ctx, budget)
        ]);
        const failed = settled.find((outcome) => outcome.status === 'rejected');
        if (failed) {
          // Lo que gastaron las dos, también la que terminó bien, viaja en el error
          failed.reason.translationStages = settled.flatMap((outcome) => {
            const result = outcome.status === 'fulfilled' ? outcome.value : outcome.reason?.translationResult;
            return result ? costStages(result, 'translation') : [];
          });
          throw failed.reason;
        }
        const [forwardDescription, forwardAnswers] = settled.map((outcome) => outcome.value);
        if (forwardDescription) {
          englishDescription = forwardDescription.texts[0];
          forwardStages.push(...costStages(forwardDescription, 'translation'));
        }
        englishAnswers = forwardAnswers.answers;
        // Corren a la vez: las respuestas solo cuentan la espera que añaden a la
        // de la descripción
        const answersWaitMs = Math.max(0, forwardAnswers.durationMs - (forwardDescription?.durationMs || 0));
        const answersScale = forwardAnswers.durationMs > 0 ? answersWaitMs / forwardAnswers.durationMs : 0;
        forwardStages.push(...costStages(forwardAnswers, 'translation')
          .map((stage) => ({ ...stage, duration: Math.round(stage.duration * answersScale) })));
      }
    } catch (translationError) {
      console.error('Translation error:', translationError.message);
      saveTranslationErrorCost('process-follow-up', costTrackingData, { detectChars, detectDurationMs, detectedLanguage }, translationError);
      let infoErrorlang = {
        error: translationError.message,
        type: translationError.code || 'TRANSLATION_ERROR',
        detectedLanguage: detectedLanguage || 'unknown',
        model: 'process-follow-up',
        myuuid: req.body.myuuid
      };

      try {
        await serviceEmail.sendMailErrorGPTIP(
          lang,
          'Translation error in processFollowUpAnswers',
          infoErrorlang,
          tenantId,
          subscriptionId
        );
      } catch (emailError) {
        console.log('Fail sending email');
        insights.error(emailError);
      }

      if (translationError.code === 'UNSUPPORTED_LANGUAGE') {
        insights.error({
          type: 'UNSUPPORTED_LANGUAGE',
          message: translationError.message,
          tenantId: tenantId,
          subscriptionId: subscriptionId,
          operation: 'process-follow-up',
          requestInfo: requestInfo
        });

        return res.status(200).send({
          result: "unsupported_language",
          message: translationError.message
        });
      }

      // Otros errores de traducción
      insights.error({
        type: 'TRANSLATION_ERROR',
        message: translationError.message,
        tenantId: tenantId,
        subscriptionId: subscriptionId,
        operation: 'process-follow-up',
        requestInfo: requestInfo
      });

      return res.status(500).send({
        result: "error",
        message: "An error occurred during translation"
      });
    }

    // 2. Construir el prompt para procesar las respuestas y actualizar la descripción
    const questionsAndAnswers = englishAnswers.map(item =>
      `Question: ${item.question}\nAnswer: ${item.answer}`
    ).join('\n\n');

    const updateRequirements = mode === 'hypothesis' ? `
      1. Preserve every relevant fact and the original perspective of the clinical description.
      2. ${INTERPRET_ANSWERS_RULE}
      3. Convert question-answer pairs into clear, self-contained clinical statements.
      4. ${NO_INFERENCE_RULE}
      5. Include known negative findings and explicitly unknown or unperformed tests when provided.
      6. Do not include the questions themselves in the final description.
      7. ${UPDATED_DESCRIPTION_LENGTH_RULE}
      8. ${CORRECTIONS_RULE}
    ` : `
      1. Maintain all relevant information from the original description, keeping numbers, units and values exactly as written (for example blood pressure 130/90).
      2. ${INTERPRET_ANSWERS_RULE}
      3. Seamlessly incorporate the new information from the answers.
      4. ${NO_INFERENCE_RULE}
      5. Keep the perspective of the original description: first person if the author describes their own symptoms, third person if a clinician describes a patient. With no written description, use first person, as if the patient is describing their symptoms.
      6. Be well-organized and clear.
      7. Not include the questions themselves, only the information.
      8. ${UPDATED_DESCRIPTION_LENGTH_RULE}
      9. ${CORRECTIONS_RULE}
    `;

    const prompt = `
      You are a medical assistant helping to update a patient's symptom description based on their answers to follow-up questions.
      
      Original description:
      "${englishDescription || NO_WRITTEN_DESCRIPTION}"
      
      Follow-up questions and answers:
      ${questionsAndAnswers}
      
      Please create an updated, comprehensive description that integrates the original information with the new details from the follow-up questions. The updated description should:

      ${updateRequirements}
      
      Return ONLY the updated description, with no additional commentary or explanation.`;

    const messages = [{ role: "user", content: prompt }];
    let requestBody = {
      messages,
      temperature: 0.3,
      max_tokens: 2000,
      top_p: 1,
      frequency_penalty: 0,
      presence_penalty: 0,
    };

    // Reemplazar la llamada directa a axios con nuestra función de failover
    let dataRequest = {
      tenantId: tenantId,
      subscriptionId: subscriptionId,
      myuuid: sanitizedData.myuuid
    };
    let model = 'gpt54mini';
    if(model == 'gpt54mini'){
      requestBody = {
        model: "gpt-5.4-mini",
        messages: [{ role: "user", content: prompt }],
        reasoning_effort: "low" //minimal, low, medium, high
      };
    } else if(model == 'gpt5mini'){
      requestBody = {
        model: "gpt-5-mini",
        messages: [{ role: "user", content: prompt }],
        reasoning_effort: "low" //minimal, low, medium, high
      };
    } 
    const aiStartTime = Date.now();
    const diagnoseResponse = await callAiWithFailover(requestBody, sanitizedData.timezone, model, 0, dataRequest);
    const aiEndTime = Date.now();
    
    // Guardar cost tracking solo en caso de éxito
    const usage = diagnoseResponse.data.usage;
    const costData = calculatePrice(usage, model);
    

    console.log(`💰 processFollowUpAnswers - AI Call: $${formatCost(costData.totalCost)} (${costData.totalTokens} tokens, ${aiEndTime - aiStartTime}ms)`);

    try {
      const stages = [];
      if (detectChars > 0) {
        const detectCost = (detectChars / 1000000) * 10;
        stages.push({
          name: 'detect_language',
          cost: detectCost,
          tokens: { input: detectChars, output: detectChars, total: detectChars },
          model: 'translation_service',
          duration: detectDurationMs,
          success: true
        });
      }
      // Traducción a inglés (gpt61terra y, si hubo respaldo, Azure)
      stages.push(...forwardStages);
      stages.push({
        name: 'ai_call',
        cost: costData.totalCost,
        tokens: { 
          input: costData.inputTokens, 
          output: costData.outputTokens, 
          total: costData.totalTokens 
        },
        model: model,
        duration: aiEndTime - aiStartTime,
        success: true
      });

      // Guardaremos al final, tras la traducción de vuelta
      var followUpStages = stages;
    } catch (costError) {
      insights.error({
        message: 'Error guardando cost tracking (pre-reverse)',
        error: costError.message,
        operation: 'processFollowUpAnswers',
        tenantId: tenantId,
        subscriptionId: subscriptionId
      });
    }
    if (!diagnoseResponse.data.choices[0].message.content) {
      insights.error({
        message: "Empty AI process-follow-up response",
        requestInfo: requestInfo,
        response: diagnoseResponse,
        operation: 'process-follow-up',
        tenantId: tenantId,
        subscriptionId: subscriptionId
      });
      throw new Error('Empty AI process-follow-up response');
    }

    // 3. Obtener la descripción actualizada
    let updatedDescription = diagnoseResponse.data.choices[0].message.content.trim();

    // 4. Traducir la descripción actualizada al idioma original si es necesario
    if (detectedLanguage !== 'en') {
      // gpt-6.1-terra con Azure de respaldo (ver llmTranslation.js)
      const translated = await translateTexts([updatedDescription], detectedLanguage, {
        timezone: sanitizedData.timezone,
        requestData: dataRequest
      }, syncBudget(requestStartedAt));
      updatedDescription = translated.texts[0];
      reverseStages = costStages(translated, 'reverse_translation');
    }

    // Añadir stage de reverse_translation y guardar definitivamente el cost tracking
    try {
      followUpStages.push(...reverseStages);
      const totalCost = followUpStages.reduce((s, st) => s + (st.cost || 0), 0);
      const totalTokens = {
        input: followUpStages.reduce((s, st) => s + (st.tokens?.input || 0), 0),
        output: followUpStages.reduce((s, st) => s + (st.tokens?.output || 0), 0),
        total: followUpStages.reduce((s, st) => s + (st.tokens?.total || 0), 0)
      };
      const finalCostRecord = {
        myuuid: costTrackingData.myuuid,
        tenantId: costTrackingData.tenantId,
        subscriptionId: costTrackingData.subscriptionId,
        operation: 'process-follow-up',
        model: model,
        lang: costTrackingData.lang,
        timezone: costTrackingData.timezone,
        stages: followUpStages,
        totalCost,
        totalTokens,
        description: costTrackingData.description,
        status: 'success',
        iframeParams: costTrackingData.iframeParams,
        operationData: { detectedLanguage }
      };
      // Cost tracking es observabilidad; no debe demorar la respuesta al usuario.
      void CostTrackingService.saveCostRecordBestEffort(finalCostRecord, {
        context: 'processFollowUpAnswers final save'
      });
      // Resumen de costes
      const sumBy = (arr, key) => arr.reduce((s, x) => s + (x?.[key] || 0), 0);
      const group = (name, modelFilter) => followUpStages.filter(s => s.name === name && (!modelFilter || modelFilter(s.model)));
      const toSummary = (arr) => ({
        cost: sumBy(arr, 'cost'),
        tokens: arr.reduce((s, x) => s + (x?.tokens?.total || 0), 0),
        duration: sumBy(arr, 'duration')
      });
      const detectAzure = toSummary(group('detect_language', m => m === 'translation_service'));
      const transAzure = toSummary(group('translation', m => m === 'translation_service'));
      const revAzure = toSummary(group('reverse_translation', m => m === 'translation_service'));
      const revLlm = toSummary(group('reverse_translation', m => m !== 'translation_service'));
      const aiCall = toSummary(group('ai_call'));
      console.log(`\n💰 RESUMEN DE COSTOS processFollowUpAnswers:`);
      console.log(`   Detect language (Azure): $${formatCost(detectAzure.cost)} (${detectAzure.tokens} chars)`);
      console.log(`   Translation (Azure): $${formatCost(transAzure.cost)} (${transAzure.tokens} chars)`);
      console.log(`   AI Call: $${formatCost(aiCall.cost)} (${aiCall.tokens} tokens, ${aiCall.duration}ms)`);
      console.log(`   Reverse Translation (gpt-6.1-terra): $${formatCost(revLlm.cost)} (${revLlm.tokens} tokens)`);
      console.log(`   Reverse Translation (Azure): $${formatCost(revAzure.cost)} (${revAzure.tokens} chars)`);
    } catch (costError) {
      insights.error({
        message: 'Error guardando cost tracking (final)',
        error: costError.message,
        operation: 'processFollowUpAnswers',
        tenantId: tenantId,
        subscriptionId: subscriptionId
      });
    }

    // 6. Preparar la respuesta final
    return res.status(200).send({
      result: 'success',
      data: {
        updatedDescription: updatedDescription
      },
      detectedLang: detectedLanguage
    });

  } catch (error) {
    let infoError = {
      body: req.body,
      error: error.message,
      code: error.code,
      statusCode: error.response?.status,
      model: 'process-follow-up',
      myuuid: req.body.myuuid,
      tenantId: tenantId,
      subscriptionId: subscriptionId
    };

    insights.error(infoError);

    let lang = req.body.lang ? req.body.lang : 'en';
    try {
      await serviceEmail.sendMailErrorGPTIP(
        lang,
        'Error in processFollowUpAnswers',
        error.message,
        tenantId,
        subscriptionId
      );
    } catch (emailError) {
      console.log('Fail sending email');
    }

    return res.status(500).send({ result: "error" });
  }
}


function validateERQuestionsRequest(data) {
  const errors = [];

  if (!data || typeof data !== 'object') {
    errors.push({ field: 'request', reason: 'Request must be a JSON object' });
    return errors;
  }

  validateCaseDescription(data, errors);

  if (!data.myuuid) {
    errors.push({ field: 'myuuid', reason: 'Field is required' });
  } else if (typeof data.myuuid !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(data.myuuid)) {
    errors.push({ field: 'myuuid', reason: 'Must be a valid UUID v4' });
  }

  if (data.timezone !== undefined && data.timezone !== '' && (typeof data.timezone !== 'string' || data.timezone.length > 64)) {
    errors.push({ field: 'timezone', reason: 'Must be a string of up to 64 characters' });
  }

  if (data.lang !== undefined) {
    if (typeof data.lang !== 'string' || data.lang.length < 2 || data.lang.length > 8) {
      errors.push({ field: 'lang', reason: 'Must be a valid language code (2-8 characters)' });
    }
  }

  // Verificar patrones sospechosos
  errors.push(...suspiciousContentErrors({ description: data.description, diseases: data.diseases }));

  return errors;
}

function sanitizeERQuestionsData(data) {
  return {
    ...data,
    description: sanitizeInput(data.description || ''),
    myuuid: data.myuuid.trim(),
    lang: data.lang ? data.lang.trim().toLowerCase() : 'en',
    timezone: data.timezone?.trim() || 'UTC'
  };
}
async function generateERQuestions(req, res) {
  const requestStartedAt = Date.now();
  const clientIp = req.headers['x-forwarded-for'] || req.connection.remoteAddress;
  const origin = req.get('origin');
  const header_language = req.headers['accept-language'];
  const subscriptionId = getHeader(req, 'x-subscription-id');
  const tenantId = getHeader(req, 'X-Tenant-Id');

  // Validar que al menos uno de los dos headers esté presente
  // APIM convierte Ocp-Apim-Subscription-Key a x-subscription-id, tenants envían X-Tenant-Id
  if (!tenantId && !subscriptionId) {
    insights.error({
      message: "Missing required headers: at least one of X-Tenant-Id or Ocp-Apim-Subscription-Key is required",
      headers: req.headers,
      endpoint: 'generateERQuestions'
    });
    return res.status(400).send({
      result: "error",
      message: "Missing required headers: at least one of X-Tenant-Id or Ocp-Apim-Subscription-Key is required"
    });
  }

  const requestInfo = {
    method: req.method,
    url: req.url,
    headers: req.headers,
    origin: origin,
    body: req.body,
    ip: clientIp,
    params: req.params,
    query: req.query,
    header_language: header_language,
    timezone: req.body.timezone
  };

  try {
    // Validar y sanitizar el request
    const validationErrors = validateERQuestionsRequest(req.body);
    if (validationErrors.length > 0) {
      insights.error({
        message: "Invalid request format or content for ER questions",
        errors: validationErrors,
        tenantId: tenantId,
        subscriptionId: subscriptionId
      }, validationRejectionProperties(req, 'generateERQuestions'));
      return res.status(400).send({
        result: "error",
        message: "Invalid request format",
        details: validationErrors
      });
    }

    const sanitizedData = sanitizeERQuestionsData(req.body);
    const { description, lang, timezone } = sanitizedData;
    requestInfo.timezone = timezone;

    // Variables para cost tracking
    const costTrackingData = {
      myuuid: req.body.myuuid,
      tenantId: tenantId,
      subscriptionId: subscriptionId,
      lang: lang,
      timezone: timezone,
      description: `${description} - ER questions`,
      iframeParams: sanitizeIframeParams(req.body.iframeParams)
    };
  let forwardStages = [];
  let reverseStages = [];
  let detectChars = 0;
  let detectDurationMs = 0;

  

    // 1. Detectar idioma y traducir a inglés si es necesario
    let englishDescription = description;
    let detectedLanguage = lang;
    try {
      if (description) {
        // Detección (Azure) — contar caracteres aparte
        const detStart = Date.now();
        const detection = await detectLanguageLocalOrAzure(description, lang);
        detectedLanguage = detection.lang;
        // Solo se imputan los caracteres que Azure factura (el detector local es gratis)
        detectChars += detection.azureCharsBilled;
        detectDurationMs = Date.now() - detStart;
        if (detectedLanguage && detectedLanguage !== 'en') {
          // Traducción a inglés con gpt-6.1-terra y Azure de respaldo
          const forward = await translateToEnglish([description], detectedLanguage, {
            timezone,
            requestData: { tenantId, subscriptionId, myuuid: req.body.myuuid }
          }, syncBudget(requestStartedAt, SYNC_TO_ENGLISH_TIMEOUT_MS));
          englishDescription = forward.texts[0];
          forwardStages = costStages(forward, 'translation');
        }
      }
    } catch (translationError) {
      console.error('Translation error:', translationError.message);
      saveTranslationErrorCost('emergency_questions', costTrackingData, { detectChars, detectDurationMs, detectedLanguage }, translationError);
      let infoErrorlang = {
        error: translationError.message,
        type: translationError.code || 'TRANSLATION_ERROR',
        detectedLanguage: detectedLanguage || 'unknown',
        model: 'follow-up',
        myuuid: req.body.myuuid,
      };

      try {
        await serviceEmail.sendMailErrorGPTIP(
          lang,
          'Translation error in generateERQuestions',
          infoErrorlang,
          tenantId,
          subscriptionId
        );
      } catch (emailError) {
        console.log('Fail sending email');
        insights.error(emailError);
      }

      if (translationError.code === 'UNSUPPORTED_LANGUAGE') {
        insights.error({
          type: 'UNSUPPORTED_LANGUAGE',
          message: translationError.message,
          tenantId: tenantId,
          subscriptionId: subscriptionId,
          operation: 'generateERQuestions',
          requestInfo: requestInfo
        });

        return res.status(200).send({
          result: "unsupported_language",
          message: translationError.message
        });
      }

      // Otros errores de traducción
      insights.error({
        type: 'TRANSLATION_ERROR',
        message: translationError.message,
        tenantId: tenantId,
        subscriptionId: subscriptionId,
        operation: 'generateERQuestions',
        requestInfo: requestInfo
      });

      return res.status(500).send({
        result: "error",
        message: "An error occurred during translation"
      });
    }

    // 2. Construir el prompt para generar preguntas iniciales

    const locationNote = locationNoteFor(req.body, englishDescription);
    const prompt = `
  You are a medical assistant helping to gather more information from a patient before making a diagnosis. The patient has provided the following initial description of their symptoms:
  
  "${englishDescription || NO_WRITTEN_DESCRIPTION}"
  ${locationNote}
  
  Analyze this description and generate 5-8 relevant follow-up questions to complete the patient's clinical profile.
  
  When formulating your questions, identify any critical information missing from the description, which may include:
  - Age, sex/gender, height, weight (if not already mentioned)
  - Duration and progression of symptoms
  - Severity, frequency, and triggers
  - Associated symptoms not yet mentioned
  - Relevant medical history or pre-existing conditions
  - Family history if potentially relevant
  - Current medications
  - Previous treatments tried
  - Potential risk factors or exposures (e.g. travel, smoking, occupational hazards, drug use, recent contact with sick individuals)
  - **Any red-flag signs** (confusion, significant weakness, severe pain, hypotension, etc.) if the description suggests an urgent condition
  - **Immunization status or immunosuppression** if indicated by the symptoms
  
  If the patient appears to be a child or infant, frame the questions as if speaking to a caregiver (parent or guardian). In that case, also include questions about developmental milestones, pediatric immunizations, and relevant birth or early childhood history.
  
  Your questions should:
  1. Focus first on missing demographic details (age, sex/gender) if not already provided.
  2. Gather more specific details about the symptoms mentioned, including timing, severity, triggers, and alleviating factors.
  3. Explore related or secondary symptoms that haven't been mentioned but could differentiate between conditions.
  4. Ask about relevant medical history, family history, current medications, and any treatments tried.
  5. Incorporate risk factors, exposures, and any red-flag or emergency indicators suggested by the symptoms.
  6. Be clear, concise, and easy for the patient to understand.
  7. Avoid medical jargon whenever possible.
  
  Do not ask for personal identifiers such as full name, address, phone number, email, or national ID. Focus only on medically relevant information.
  Format your response as a JSON array of strings, with each string being a question. For example:
  ["Question 1?", "Question 2?", "Question 3?", "Question 4?", "Question 5?", "Question 6?", "Question 7?", "Question 8?"]
  
  Your response should be ONLY the JSON array, with no additional text or explanation.
  `;


    const messages = [{ role: "user", content: prompt }];
    let requestBody = {
      messages,
      temperature: 0.7,
      max_tokens: 1000,
      top_p: 1,
      frequency_penalty: 0,
      presence_penalty: 0,
    };

    // Reemplazar la llamada directa a axios con nuestra función de failover
    let dataRequest = {
      tenantId: tenantId,
      subscriptionId: subscriptionId,
      myuuid: sanitizedData.myuuid
    };
    const aiStartTime = Date.now();
    let model = 'gpt54mini';
    if(model == 'gpt54mini'){
      requestBody = {
        model: "gpt-5.4-mini",
        messages: [{ role: "user", content: prompt }],
        reasoning_effort: "low" //minimal, low, medium, high
      };
    } else if(model == 'gpt5mini'){
      requestBody = {
        model: "gpt-5-mini",
        messages: [{ role: "user", content: prompt }],
        reasoning_effort: "low" //minimal, low, medium, high
      };
    } 
    const diagnoseResponse = await callAiWithFailover(requestBody, sanitizedData.timezone, model, 0, dataRequest);
    let aiEndTime = Date.now();

    // Calcular costos y tokens para la llamada AI
    const usage = diagnoseResponse.data.usage;
    const costData = calculatePrice(usage, model);
    console.log(`💰 generateERQuestions - AI Call: $${formatCost(costData.totalCost)} (${costData.totalTokens} tokens, ${aiEndTime - aiStartTime}ms)`);
    // Guardar cost tracking multi-etapa
    try {
      const stages = [];
      if (detectChars > 0) {
        const detectCost = (detectChars / 1000000) * 10;
        stages.push({
          name: 'detect_language',
          cost: detectCost,
          tokens: { input: detectChars, output: detectChars, total: detectChars },
          model: 'translation_service',
          duration: detectDurationMs,
          success: true
        });
      }
      // Traducción a inglés (gpt61terra y, si hubo respaldo, Azure)
      stages.push(...forwardStages);
      stages.push({
        name: 'ai_call',
        cost: costData.totalCost,
        tokens: { input: costData.inputTokens, output: costData.outputTokens, total: costData.totalTokens },
        model: model,
        duration: aiEndTime - aiStartTime,
        success: true
      });
      // reverse_translation se añade tras traducir las preguntas
      var erStages = stages;
    } catch (costError) {
      insights.error({
        message: 'Error guardando cost tracking (pre-reverse)',
        error: costError.message,
        operation: 'generateERQuestions',
        tenantId: tenantId,
        subscriptionId: subscriptionId
      });
    }

    if (!diagnoseResponse.data.choices[0].message.content) {
      insights.error({
        message: "No response from AI",
        requestInfo: requestInfo,
        response: diagnoseResponse,
        operation: 'er-questions',
        tenantId: tenantId,
        subscriptionId: subscriptionId
      });
      throw new Error('Empty AI er-questions response');
    }

    // 3. Procesar la respuesta
    let questions;
    try {
      const content = diagnoseResponse.data.choices[0].message.content;
      questions = await parseJsonWithFixes(content, 'questions');

      if (!Array.isArray(questions)) {
        throw new Error('Response is not an array');
      }
    } catch (parseError) {
      insights.error({
        message: "Failed to parse follow-up questions",
        error: parseError.message,
        rawResponse: diagnoseResponse.data.choices[0].message.content,
        tenantId: tenantId,
        subscriptionId: subscriptionId,
        operation: 'generateERQuestions',
        requestInfo: requestInfo
      });

      let infoError = {
        myuuid: sanitizedData.myuuid,
        operation: 'er-questions',
        error: parseError.message,
        rawResponse: diagnoseResponse.data.choices[0].message.content,
        model: 'follow-up'
      };
      try {
        await serviceEmail.sendMailErrorGPTIP(
          sanitizedData.lang,
          'Failed to parse follow-up questions',
          infoError,
          tenantId,
          subscriptionId
        );
      } catch (emailError) {
        console.log('Fail sending email');
        insights.error(emailError);
      }

      return res.status(200).send({ result: "error" });
    }

    // 4. Traducir las preguntas al idioma original si es necesario
    if (detectedLanguage !== 'en') {
      // gpt-6.1-terra con Azure de respaldo (ver llmTranslation.js)
      const translated = await translateTexts(questions, detectedLanguage, {
        timezone: sanitizedData.timezone,
        requestData: dataRequest
      }, syncBudget(requestStartedAt));
      questions = translated.texts;
      reverseStages = costStages(translated, 'reverse_translation');
    }

    // Añadir reverse_translation y guardar definitivamente
    try {
      erStages.push(...reverseStages);
      const totalCost = erStages.reduce((s, st) => s + (st.cost || 0), 0);
      const totalTokens = {
        input: erStages.reduce((s, st) => s + (st.tokens?.input || 0), 0),
        output: erStages.reduce((s, st) => s + (st.tokens?.output || 0), 0),
        total: erStages.reduce((s, st) => s + (st.tokens?.total || 0), 0)
      };
      const emergencyQuestionsCostRecord = {
        myuuid: costTrackingData.myuuid,
        tenantId: costTrackingData.tenantId,
        subscriptionId: costTrackingData.subscriptionId,
        operation: 'emergency_questions',
        model: model,
        lang: costTrackingData.lang,
        timezone: costTrackingData.timezone,
        stages: erStages,
        totalCost,
        totalTokens,
        description: costTrackingData.description,
        status: 'success',
        iframeParams: costTrackingData.iframeParams,
        operationData: { }
      };
      void CostTrackingService.saveCostRecordBestEffort(emergencyQuestionsCostRecord, {
        context: 'emergencyQuestions final save'
      });
      // Resumen de costes
      const sumBy = (arr, key) => arr.reduce((s, x) => s + (x?.[key] || 0), 0);
      const group = (name, modelFilter) => erStages.filter(s => s.name === name && (!modelFilter || modelFilter(s.model)));
      const toSummary = (arr) => ({
        cost: sumBy(arr, 'cost'),
        tokens: arr.reduce((s, x) => s + (x?.tokens?.total || 0), 0),
        duration: sumBy(arr, 'duration')
      });
      const detectAzure = toSummary(group('detect_language', m => m === 'translation_service'));
      const transAzure = toSummary(group('translation', m => m === 'translation_service'));
      const revAzure = toSummary(group('reverse_translation', m => m === 'translation_service'));
      const revLlm = toSummary(group('reverse_translation', m => m !== 'translation_service'));
      const aiCall = toSummary(group('ai_call'));
      console.log(`\n💰 RESUMEN DE COSTOS generateERQuestions:`);
      console.log(`   Detect language (Azure): $${formatCost(detectAzure.cost)} (${detectAzure.tokens} chars)`);
      console.log(`   Translation (Azure): $${formatCost(transAzure.cost)} (${transAzure.tokens} chars)`);
      console.log(`   AI Call: $${formatCost(aiCall.cost)} (${aiCall.tokens} tokens, ${aiCall.duration}ms)`);
      console.log(`   Reverse Translation (gpt-6.1-terra): $${formatCost(revLlm.cost)} (${revLlm.tokens} tokens)`);
      console.log(`   Reverse Translation (Azure): $${formatCost(revAzure.cost)} (${revAzure.tokens} chars)`);
    } catch (costError) {
      insights.error({
        message: 'Error guardando cost tracking (final)',
        error: costError.message,
        operation: 'generateERQuestions',
        tenantId: tenantId,
        subscriptionId: subscriptionId
      });
    }

    // 6. Preparar la respuesta final
    return res.status(200).send({
      result: 'success',
      data: {
        questions: questions
      },
      detectedLang: detectedLanguage
    });

  } catch (error) {
    let infoError = {
      body: req.body,
      error: error.message,
      code: error.code,
      statusCode: error.response?.status,
      model: 'follow-up',
      myuuid: req.body.myuuid,
      tenantId: tenantId,
      subscriptionId: subscriptionId
    };
    insights.error(infoError);

    try {
      let lang = req.body.lang ? req.body.lang : 'en';
      await serviceEmail.sendMailErrorGPTIP(
        lang,
        'Error in generateERQuestions',
        error.message,
        tenantId,
        subscriptionId
      );
    } catch (emailError) {
      console.log('Fail sending email');
    }

    return res.status(500).send({ result: "error" });
  }
}

module.exports = {
  generateFollowUpQuestions,
  processFollowUpAnswers,
  generateERQuestions
}; 