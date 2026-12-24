'use strict';
/**
 * PROJECT L — أداة تحليل المحادثات السابقة (§4.5).
 *
 * غلاف حول conversationImporter.analyzeImport (تحليل خالٍ من الآثار
 * الجانبية): فصل الأطراف، ترتيب زمني، تحليل أسلوب إحصائي لكل طرف،
 * مواضيع وآخر موضوع، ومسودة ذاكرة للطرف المستهدف فقط.
 * الاعتماد والحفظ يبقيان في مسار الاستيراد الإداري (commit) لا هنا.
 * معطلة افتراضياً (TOOL_CONVERSATION_ANALYSIS_ENABLED).
 */
const importer = require('../conversationImporter');

const MAX_TEXT_LENGTH = 500000;

const INPUT_SCHEMA = {
  type: 'object',
  required: ['text'],
  properties: {
    text: { type: 'string' },
    telegramId: { type: ['number', 'string', 'null'] },
    otherParty: { type: ['number', 'string', 'null'] },
    telegramExport: { type: 'boolean' },
  },
};
const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['messageCount', 'topics', 'lastTopic', 'memoryDraftCount'],
  properties: {
    messageCount: { type: 'number' },
    ownMessageCount: { type: 'number' },
    writingStyle: { type: 'object' },
    writingStyles: { type: 'object' },
    topics: { type: 'array' },
    lastTopic: { type: ['string', 'null'] },
    memoryDraftCount: { type: 'number' },
    warnings: { type: 'array', items: { type: 'string' } },
  },
};

function makeError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.publicMessage = message;
  return error;
}

function validateInput(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw makeError('INVALID_INPUT', 'المدخلات يجب أن تكون كائناً يحتوي على text.');
  }
  const text = String(input.text || '');
  if (!text.trim()) {
    throw makeError('INVALID_INPUT', 'نص المحادثة فارغ.');
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw makeError('INVALID_INPUT', 'نص المحادثة أطول من الحد المسموح.');
  }
  return {
    text,
    telegramId: input.telegramId ?? null,
    otherParty: input.otherParty ?? null,
    telegramExport: Boolean(input.telegramExport),
  };
}

function validateResult(result) {
  return Boolean(
    result &&
    Number.isFinite(Number(result.messageCount)) &&
    Array.isArray(result.topics) &&
    Number.isFinite(Number(result.memoryDraftCount))
  );
}

async function run(input) {
  const normalized = validateInput(input);
  const draft = importer.analyzeImport(normalized.text, {
    telegramId: normalized.telegramId,
    otherParty: normalized.otherParty,
    telegramExport: normalized.telegramExport,
  });
  const result = {
    messageCount: draft.messageCount,
    ownMessageCount: draft.ownMessageCount,
    writingStyle: draft.writingStyle,
    writingStyles: draft.writingStyles,
    topics: (draft.topics || []).slice(0, 20),
    lastTopic: draft.lastTopic || null,
    memoryDraftCount: (draft.memoryDrafts || []).length,
    warnings: draft.warnings || [],
  };
  if (!validateResult(result)) {
    throw makeError('INVALID_MODEL_RESULT', 'نتيجة تحليل المحادثة غير صالحة.');
  }
  return result;
}

function formatConversationAnalysisResult(result) {
  if (!validateResult(result)) return 'تعذر تحليل المحادثة: نتيجة غير صالحة.';
  const sections = [
    `رسائل محللة: ${result.messageCount} (من الطرف المستهدف: ${result.ownMessageCount})`,
  ];
  if (result.topics && result.topics.length) {
    sections.push(`أبرز المواضيع:\n${result.topics.slice(0, 10).map((topic) => `• ${topic.title} (${topic.count})`).join('\n')}`);
  }
  if (result.lastTopic) sections.push(`آخر موضوع مناقش: ${result.lastTopic}`);
  const style = result.writingStyle || {};
  if (style.messageCount) {
    sections.push(`أسلوب الطرف المستهدف: متوسط طول الرسالة ${style.averageLength} حرفاً، نسبة الأسئلة ${style.questionRatio}، إيموجي ${style.emojiCount}.`);
  }
  sections.push(`مسودات ذاكرة مستخرجة (بانتظار المراجعة): ${result.memoryDraftCount}`);
  if (result.warnings && result.warnings.length) {
    sections.push(`تنبيهات: ${result.warnings.join(' | ')}`);
  }
  return sections.join('\n\n');
}

module.exports = {
  INPUT_SCHEMA,
  OUTPUT_SCHEMA,
  validateInput,
  validateResult,
  run,
  formatConversationAnalysisResult,
  MAX_TEXT_LENGTH,
};
