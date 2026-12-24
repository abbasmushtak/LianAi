'use strict';
/**
 * PROJECT L — Phase 2 tool engine.
 * Central registry, permissions, validation, timeouts, monitoring and usage logs.
 * Every tool failure is isolated from the text conversation and other tools.
 */
const { config } = require('./config');
const db = require('./db');
const logger = require('./logger');
const imageTool = require('./tools/image');
const videoTool = require('./tools/video');
const audioTool = require('./tools/audio');
const profileTool = require('./tools/profile');
const conversationAnalysisTool = require('./tools/conversationAnalysis');
const researchTool = require('./tools/research');

const registry = new Map();
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

function makeToolError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.publicMessage = message;
  return error;
}

function rolesFor(context) {
  return context && Array.isArray(context.roles)
    ? context.roles.map((role) => String(role))
    : [];
}

function hasRole(context, role) {
  return rolesFor(context).includes(role);
}

function sanitizeMessage(error) {
  let message = String(error && error.message ? error.message : error || 'unknown error');
  for (const key of config.geminiApiKeys) {
    if (key) message = message.split(key).join('[hidden]');
  }
  return message.slice(0, 500);
}

function errorInfo(error, fallbackCode = 'TOOL_FAILED') {
  const rawCode = error && error.code
    ? String(error.code)
    : (error && error.name === 'AbortError' ? 'ABORT_ERR' : fallbackCode);
  const code = rawCode === 'ABORT_ERR' ? 'TIMEOUT' : rawCode;
  let message = error && error.publicMessage ? String(error.publicMessage) : '';
  if (!message) {
    if (code === 'TIMEOUT') message = 'انتهت مهلة تنفيذ الأداة.';
    else if (code === 'INVALID_INPUT' || code === 'INVALID_IMAGE_TYPE' || code === 'FILE_TOO_LARGE') message = error.message;
    else message = 'فشل تنفيذ الأداة. المحادثة النصية ما زالت تعمل.';
  }
  return { code, message: sanitizeMessage(message) };
}

function recordUsage(toolName, context, status, durationMs, error = null, resultType = null) {
  try {
    db.logToolUsage({
      toolName,
      actorId: context && context.telegramId != null ? context.telegramId : (context && context.adminId),
      status,
      durationMs,
      error: error ? `${error.code || 'TOOL_ERROR'}: ${error.message}` : null,
      resultType,
    });
  } catch (e) {
    // Monitoring must never take down the conversation.
    logger.error('tools', `تعذر تسجيل استخدام الأداة: ${e.message}`);
  }
}

function publicTool(tool) {
  return {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    version: tool.version,
    enabled: tool.enabled,
    implemented: tool.implemented,
    allowedRoles: [...tool.allowedRoles],
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    capabilities: [...tool.capabilities],
    executions: tool.executions,
    successes: tool.successes,
    failures: tool.failures,
    lastStatus: tool.lastStatus,
    lastDurationMs: tool.lastDurationMs,
    lastErrorCode: tool.lastErrorCode,
  };
}

function registerTool(name, definition = {}) {
  if (!TOOL_NAME_PATTERN.test(name)) {
    throw new Error(`اسم الأداة غير صالح: ${name}`);
  }
  if (registry.has(name)) return registry.get(name);
  const implemented = definition.implemented !== false;
  const tool = {
    name,
    label: definition.label || name,
    description: definition.description || '',
    version: String(definition.version || '1.0.0'),
    enabled: implemented && definition.enabled === true,
    implemented,
    adminOnly: definition.adminOnly === true,
    allowedRoles: Array.isArray(definition.allowedRoles) && definition.allowedRoles.length
      ? [...definition.allowedRoles]
      : ['admin'],
    requiredInputs: Array.isArray(definition.requiredInputs) ? [...definition.requiredInputs] : [],
    inputSchema: definition.inputSchema || { type: 'object', required: [] },
    outputSchema: definition.outputSchema || null,
    capabilities: Array.isArray(definition.capabilities) ? [...definition.capabilities] : [],
    timeoutMs: Number(definition.timeoutMs) > 0 ? Number(definition.timeoutMs) : config.toolTimeoutMs,
    run: definition.run || (async () => {
      throw makeToolError('TOOL_NOT_IMPLEMENTED', 'هذه الأداة غير مفعّلة بعد.');
    }),
    validateInput: definition.validateInput || null,
    validateResult: definition.validateResult || null,
    executions: 0,
    successes: 0,
    failures: 0,
    lastStatus: 'never_executed',
    lastDurationMs: null,
    lastErrorCode: null,
  };
  registry.set(name, tool);
  logger.info('tools', `تم تسجيل أداة: ${name} (${implemented ? 'جاهزة' : 'غير منفذة'}، ${tool.enabled ? 'مفعلة' : 'معطلة'})`);
  return tool;
}

function restoreToolStates() {
  // Environment variables are bootstrap defaults. Once an admin has saved a
  // state, that explicit choice must survive reinitialization and restarts.
  const environmentTools = {
    image: config.toolImageEnabled,
    video: config.toolVideoEnabled,
    audio: config.toolAudioEnabled,
    profile: config.toolProfileEnabled,
    conversation_analysis: config.toolConversationAnalysisEnabled,
    research: config.toolResearchEnabled,
    trends: config.toolTrendsEnabled,
  };
  for (const tool of registry.values()) {
    if (!tool.implemented) {
      tool.enabled = false;
      continue;
    }
    try {
      const saved = db.getSetting(`tool.enabled.${tool.name}`);
      if (saved !== null) tool.enabled = saved === 'true';
      else tool.enabled = Boolean(environmentTools[tool.name]);
    } catch (e) {
      // Fail closed if persisted state cannot be read; never re-enable from env.
      tool.enabled = false;
      logger.warn('tools', `تعذر قراءة حالة ${tool.name}: ${e.message}`);
    }
  }
}

function initPhase2Tools() {
  const definitions = [
    {
      name: 'image',
      label: 'فهم الصور وOCR',
      description: 'وصف الصورة وسياقها واستخراج النص الظاهر عبر Gemini',
      implemented: true,
      enabled: config.toolImageEnabled,
      allowedRoles: ['user', 'admin'],
      requiredInputs: ['image'],
      inputSchema: imageTool.INPUT_SCHEMA,
      outputSchema: imageTool.OUTPUT_SCHEMA,
      capabilities: ['image_understanding', 'ocr'],
      timeoutMs: config.toolTimeoutMs,
      validateInput: imageTool.validateInput,
      validateResult: imageTool.validateResult,
      run: imageTool.run,
    },
    {
      name: 'video',
      label: 'تحليل فيديو وروابط',
      description: 'YouTube/Shorts وInstagram Reels وTikTok — بيانات الروابط وتحليل الفيديو المرفوع',
      implemented: true,
      enabled: config.toolVideoEnabled,
      allowedRoles: ['user', 'admin'],
      requiredInputs: [],
      inputSchema: videoTool.INPUT_SCHEMA,
      outputSchema: videoTool.OUTPUT_SCHEMA,
      capabilities: ['link_metadata', 'video_understanding'],
      timeoutMs: config.toolTimeoutMs,
      validateInput: videoTool.validateInput,
      validateResult: videoTool.validateResult,
      run: videoTool.run,
    },
    {
      name: 'audio',
      label: 'تحليل الصوت والتفريغ',
      description: 'تفريغ الرسائل الصوتية وفهم محتواها عبر Gemini (D-10) — معطلة افتراضياً وتحتاج حد حجم',
      implemented: true,
      enabled: config.toolAudioEnabled,
      allowedRoles: ['user', 'admin'],
      requiredInputs: ['audio'],
      inputSchema: audioTool.INPUT_SCHEMA,
      outputSchema: audioTool.OUTPUT_SCHEMA,
      capabilities: ['speech_transcription', 'audio_understanding'],
      timeoutMs: config.toolTimeoutMs,
      validateInput: audioTool.validateInput,
      validateResult: audioTool.validateResult,
      run: audioTool.run,
    },
    {
      name: 'profile',
      label: 'تحليل الحسابات',
      description: 'تحليل وصفي لنص حساب يقدمه المستخدم فقط (بلا جلب من المنصات وبلا استنتاجات هوية)',
      implemented: true,
      enabled: config.toolProfileEnabled,
      allowedRoles: ['user', 'admin'],
      requiredInputs: ['profileText'],
      inputSchema: profileTool.INPUT_SCHEMA,
      outputSchema: profileTool.OUTPUT_SCHEMA,
      capabilities: ['profile_analysis'],
      timeoutMs: config.toolTimeoutMs,
      validateInput: profileTool.validateInput,
      validateResult: profileTool.validateResult,
      run: profileTool.run,
    },
    {
      name: 'conversation_analysis',
      label: 'تحليل محادثات سابقة',
      description: 'فصل أطراف وأسلوب ومواضيع من نص محادثة مقدم (دون حفظ؛ الاعتماد في مسار الاستيراد)',
      implemented: true,
      enabled: config.toolConversationAnalysisEnabled,
      allowedRoles: ['user', 'admin'],
      requiredInputs: ['text'],
      inputSchema: conversationAnalysisTool.INPUT_SCHEMA,
      outputSchema: conversationAnalysisTool.OUTPUT_SCHEMA,
      capabilities: ['conversation_analysis'],
      timeoutMs: config.toolTimeoutMs,
      validateInput: conversationAnalysisTool.validateInput,
      validateResult: conversationAnalysisTool.validateResult,
      run: conversationAnalysisTool.run,
    },
    {
      name: 'research',
      label: 'بحث خارجي',
      description: 'بحث عبر مصدر HTTPS يضبطه المالك (RESEARCH_API_URL) مع قائمة نطاقات صريحة',
      implemented: true,
      enabled: config.toolResearchEnabled,
      allowedRoles: ['user', 'admin'],
      requiredInputs: ['query'],
      inputSchema: researchTool.INPUT_SCHEMA,
      outputSchema: researchTool.OUTPUT_SCHEMA,
      capabilities: ['external_research'],
      timeoutMs: config.toolTimeoutMs,
      validateInput: researchTool.validateInput,
      validateResult: researchTool.validateResult,
      run: researchTool.run,
    },
    {
      name: 'trends',
      label: 'الترندات',
      description: 'ترندات عبر مصدر البحث نفسه (ليست بيانات منصات مباشرة)',
      implemented: true,
      enabled: config.toolTrendsEnabled,
      allowedRoles: ['user', 'admin'],
      requiredInputs: [],
      inputSchema: researchTool.TRENDS_INPUT_SCHEMA,
      outputSchema: researchTool.OUTPUT_SCHEMA,
      capabilities: ['trends'],
      timeoutMs: config.toolTimeoutMs,
      validateInput: researchTool.validateTrendsInput,
      validateResult: researchTool.validateResult,
      run: researchTool.runTrends,
    },
  ];
  for (const definition of definitions) {
    if (!registry.has(definition.name)) registerTool(definition.name, definition);
  }
  restoreToolStates();
  logger.info('tools', `Phase 2 — ${registry.size} أدوات مسجلة؛ الأدوات غير المنفذة تبقى معطلة`);
  return listTools();
}

function listTools() {
  return Array.from(registry.values()).map(publicTool);
}

function getTool(name) {
  const tool = registry.get(name);
  return tool ? publicTool(tool) : null;
}

function isToolEnabled(name) {
  const tool = registry.get(name);
  return Boolean(tool && tool.enabled && tool.implemented);
}

function setToolEnabled(name, enabled, context = {}) {
  const tool = registry.get(name);
  if (!tool) return false;
  if (!hasRole(context, 'admin')) {
    throw makeToolError('PERMISSION_DENIED', 'تعديل الأدوات يتطلب صلاحيات مشرف.');
  }
  if (!tool.implemented) {
    throw makeToolError('TOOL_NOT_IMPLEMENTED', 'هذه الأداة غير منفذة ولا يمكن تفعيلها.');
  }
  const nextState = Boolean(enabled);
  try {
    db.setSetting(`tool.enabled.${tool.name}`, nextState ? 'true' : 'false');
  } catch (e) {
    throw makeToolError('SETTINGS_FAILED', `تعذر حفظ حالة الأداة: ${e.message}`);
  }
  const previousState = tool.enabled;
  tool.enabled = nextState;
  if (context.adminId != null) {
    try {
      db.audit(context.adminId, `tool.${nextState ? 'enable' : 'disable'}`, `tool=${tool.name}`, true,
        { previousValue: String(previousState), newValue: String(nextState) });
    } catch (e) {
      logger.error('tools', `تعذر تسجيل تدقيق الأداة: ${e.message}`);
    }
  }
  return true;
}

function validateRequiredInputs(input, requiredInputs) {
  for (const field of requiredInputs) {
    if (input == null || input[field] == null) {
      throw makeToolError('INVALID_INPUT', `المدخل المطلوب ${field} غير موجود.`);
    }
  }
}

async function runWithTimeout(tool, input, context) {
  const controller = new AbortController();
  let timer = null;
  const execution = Promise.resolve().then(() => tool.run(input, { ...context, signal: controller.signal }));
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(makeToolError('TIMEOUT', 'انتهت مهلة تنفيذ الأداة.'));
    }, tool.timeoutMs);
  });
  try {
    return await Promise.race([execution, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function executeTool(name, input = {}, context = {}) {
  const startedAt = Date.now();
  const tool = registry.get(name);
  if (!tool) {
    const info = errorInfo(makeToolError('TOOL_NOT_FOUND', 'الأداة غير موجودة.'), 'TOOL_NOT_FOUND');
    recordUsage(name, context, 'not_found', Date.now() - startedAt, info);
    return { ok: false, tool: name, error: info.message, code: info.code, durationMs: Date.now() - startedAt };
  }

  tool.executions++;
  const fail = (error, fallbackCode) => {
    const info = errorInfo(error, fallbackCode);
    const durationMs = Date.now() - startedAt;
    tool.failures++;
    tool.lastStatus = 'error';
    tool.lastDurationMs = durationMs;
    tool.lastErrorCode = info.code;
    recordUsage(name, context, 'error', durationMs, info);
    // Do not log raw provider/download errors: they can contain user data.
    logger.error('tools', `فشل الأداة ${name} [${info.code}]: ${info.message}`);
    return { ok: false, tool: name, error: info.message, code: info.code, durationMs };
  };

  if (!tool.enabled || !tool.implemented) {
    return fail(makeToolError('TOOL_DISABLED', 'الأداة معطلة.'), 'TOOL_DISABLED');
  }
  if (!canExecute(tool, context)) {
    return fail(makeToolError('PERMISSION_DENIED', 'ليس لديك صلاحية تنفيذ هذه الأداة.'), 'PERMISSION_DENIED');
  }

  try {
    let normalizedInput = input;
    if (tool.validateInput) normalizedInput = await tool.validateInput(input, context);
    else validateRequiredInputs(input, tool.requiredInputs);

    const result = await runWithTimeout(tool, normalizedInput, context);
    if (tool.validateResult && !(await tool.validateResult(result, context))) {
      throw makeToolError('INVALID_RESULT', 'نتيجة الأداة لا تطابق التعريف.');
    }
    const durationMs = Date.now() - startedAt;
    tool.successes++;
    tool.lastStatus = 'success';
    tool.lastDurationMs = durationMs;
    tool.lastErrorCode = null;
    const resultType = result === null ? 'null' : (Array.isArray(result) ? 'array' : typeof result);
    recordUsage(name, context, 'success', durationMs, null, resultType);
    return { ok: true, tool: name, result, durationMs };
  } catch (error) {
    return fail(error);
  }
}

function canExecute(tool, context) {
  const roles = rolesFor(context);
  if (tool.adminOnly && !roles.includes('admin')) return false;
  return tool.allowedRoles.some((role) => roles.includes(role));
}

// Backwards-compatible alias for the Phase 1 startup call.
function initPhase1Tools() {
  return initPhase2Tools();
}

module.exports = {
  registerTool,
  listTools,
  getTool,
  isToolEnabled,
  setToolEnabled,
  executeTool,
  initPhase2Tools,
  initPhase1Tools,
};
