'use strict';
/**
 * PROJECT L — conversation engine.
 * Permissions -> bounded context -> persona -> Gemini -> validation -> persistence.
 * Media tools are isolated and never make the text engine dependent on them.
 */
const db = require('./db');
const personality = require('./personality');
const memory = require('./memory');
const gemini = require('./gemini');
const tools = require('./tools');
const imageTool = require('./tools/image');
const videoTool = require('./tools/video');
const contextEngine = require('./context');
const security = require('./security');
const logger = require('./logger');
const { config } = require('./config');

const SENSITIVE_MESSAGE_PLACEHOLDER = '[رسالة محجوبة: تحتوي على بيانات حساسة]';
const SENSITIVE_REPLY = 'لا أرسل كلمات المرور أو رموز التحقق أو مفاتيح API. احذف الرسالة الحساسة ولا ترسلها مرة أخرى.';
const IMAGE_DISABLED_REPLY = 'أداة تحليل الصور معطلة حالياً. المحادثة النصية تعمل بصورة طبيعية.';
const IMAGE_ERROR_REPLY = 'تعذر تحليل الصورة في هذه المرة. لا أستطيع ادعاء رؤيتها؛ حاول مرة أخرى أو أرسل نصاً.';
const VIDEO_DISABLED_REPLY = 'أداة الفيديو والروابط معطلة حالياً. المحادثة النصية والصور تعملان بصورة طبيعية.';
const VIDEO_ERROR_REPLY = 'تعذر الوصول إلى بيانات الفيديو. لا أستطيع ادعاء مشاهدته أو سماع صوته.';

function saveAssistant(userId, reply, { persistContent = true, conversationId = null } = {}) {
  let safeReply = memory.isSensitive(reply) ? SENSITIVE_REPLY : String(reply || '');
  const validation = security.validateAssistantReply(safeReply);
  if (!validation.ok) safeReply = validation.code === 'SENSITIVE_REPLY' ? SENSITIVE_REPLY : 'تعذر صياغة رد مناسب. حاول مرة أخرى.';
  safeReply = personality.normalizeReplyPunctuation(safeReply);
  if (!safeReply.trim()) safeReply = 'لم أتمكن من صياغة رد.';
  const storedReply = persistContent ? safeReply : '[نتيجة وسائط — لم تُحفظ نصياً]';
  db.saveMessage(userId, 'assistant', storedReply, 'text', null, { processingStatus: 'answered', conversationId });
  return safeReply;
}

function updateMemorySafely(userId, userText, reply, options = {}) {
  if (!userText) return null;
  try {
    return memory.updateMemoryFromConversation(userId, userText, reply, options);
  } catch (e) {
    logger.error('conversation', `فشل تحديث الذاكرة: ${e.message}`);
    return null;
  }
}

function parseForgetCommand(text) {
  const match = String(text || '').trim().match(/^(?:امسح|احذف|انس|انسى)\s+(?:ذاكرة\s+)?(.+)$/i);
  return match ? match[1].trim() : null;
}

async function handleImage({ user, telegramId, messageText, recent, media, context, messageId }) {
  let reply;
  let toolResult = null;
  if (!media) reply = 'لم تصل بيانات الصورة. أرسل الصورة مرة أخرى.';
  else if (!tools.isToolEnabled('image')) reply = IMAGE_DISABLED_REPLY;
  else {
    contextEngine.markToolPending(messageId, 'image');
    const contextText = recent.slice(-6).map((message) => `${message.role === 'user' ? 'المستخدم' : 'ليان'}: ${message.text}`).join('\n');
    const execution = await tools.executeTool('image', {
      image: media, prompt: messageText || undefined, contextText,
    }, { roles: ['user'], telegramId, userId: user.id });
    toolResult = execution;
    if (!execution.ok) {
      reply = execution.error || IMAGE_ERROR_REPLY;
      logger.warn('conversation', `فشل أداة الصور للمستخدم ${telegramId}: ${execution.code || 'UNKNOWN'}`);
    } else reply = imageTool.formatImageResult(execution.result);
  }
  reply = saveAssistant(user.id, reply, { persistContent: false, conversationId: context && context.conversation ? context.conversation.id : null });
  updateMemorySafely(user.id, messageText, reply, { messageId, sourceRef: messageReference(messageId) });
  if (messageId) contextEngine.markProcessed(messageId, 'answered', { result_summary: reply });
  return { action: 'reply', user, reply, messageId, tool: toolResult ? { name: 'image', ok: toolResult.ok, code: toolResult.code || null } : null };
}

async function handleVideo({ user, telegramId, messageText, recent, media = null, link = null, context, messageId }) {
  let reply;
  let toolResult = null;
  if (!link && !media) reply = 'لم تصل بيانات الفيديو. أرسل الفيديو مرة أخرى.';
  else if (!tools.isToolEnabled('video')) reply = VIDEO_DISABLED_REPLY;
  else {
    contextEngine.markToolPending(messageId, 'video');
    const contextText = recent.slice(-6).map((message) => `${message.role === 'user' ? 'المستخدم' : 'ليan'}: ${message.text}`).join('\n');
    const input = { ...(link ? { url: link } : {}), ...(media ? { video: media } : {}), prompt: messageText || undefined, contextText };
    const execution = await tools.executeTool('video', input, { roles: ['user'], telegramId, userId: user.id });
    toolResult = execution;
    if (!execution.ok) {
      reply = execution.error || VIDEO_ERROR_REPLY;
      logger.warn('conversation', `فشل أداة الفيديو للمستخدم ${telegramId}: ${execution.code || 'UNKNOWN'}`);
    } else reply = videoTool.formatVideoResult(execution.result);
  }
  reply = saveAssistant(user.id, reply, { persistContent: false, conversationId: context && context.conversation ? context.conversation.id : null });
  updateMemorySafely(user.id, messageText, reply, { messageId, sourceRef: messageReference(messageId) });
  if (messageId) contextEngine.markProcessed(messageId, 'answered', { result_summary: reply });
  return { action: 'reply', user, reply, messageId, tool: toolResult ? { name: 'video', ok: toolResult.ok, code: toolResult.code || null } : null };
}

function messageReference(messageId) {
  return messageId == null ? null : `message:${messageId}`;
}

async function handleIncoming({
  telegramId, username, displayName, text, messageType = 'text', telegramMessageId = null,
  media = null, telegramChatId = null,
}) {
  const messageText = String(text || '');
  let user = db.upsertUser({ telegramId, username, displayName });
  db.incrementMessageCount(user.id);

  if (!config.requireApproval && user.status === 'PENDING') {
    db.setUserStatus(telegramId, 'APPROVED');
    user = { ...user, status: 'APPROVED' };
  }

  const sensitive = memory.isSensitive(messageText);
  const isVideo = messageType === 'video' || Boolean(media && media.kind === 'video');
  const isImage = !isVideo && (messageType === 'image' || Boolean(media));
  const storedText = sensitive
    ? SENSITIVE_MESSAGE_PLACEHOLDER
    : (isImage ? (messageText || '[صورة]') : (isVideo ? (messageText || '[فيديو]') : messageText));
  const storedMessageType = isImage ? 'image' : (isVideo ? 'video' : messageType);

  if (config.requireApproval && user.status === 'PENDING') {
    const messageId = db.saveMessage(user.id, 'user', storedText, storedMessageType, telegramMessageId, {
      telegramChatId, processingStatus: 'pending_approval',
    });
    logger.info('conversation', `طلب جديد بانتظار الموافقة: ${telegramId}`);
    return { action: 'pending', user, reply: null, messageId };
  }
  if (['REJECTED', 'BLOCKED', 'PAUSED'].includes(user.status)) {
    const messageId = db.saveMessage(user.id, 'user', storedText, storedMessageType, telegramMessageId, {
      telegramChatId, processingStatus: 'blocked',
    });
    logger.info('conversation', `مستخدم ${user.status}: ${telegramId} — لا رد`);
    return { action: 'blocked', user, reply: null, messageId };
  }

  // Load context before saving the current message to avoid duplication.
  const context = contextEngine.loadContext(user.id, messageText, telegramChatId);
  const messageId = db.saveMessage(user.id, 'user', storedText, storedMessageType, telegramMessageId, {
    telegramChatId, conversationId: context.conversation.id, processingStatus: 'processing',
  });
  if (!sensitive) contextEngine.trackIncomingMessage(user.id, messageId, messageText, storedMessageType, telegramChatId);

  if (sensitive) {
    const reply = saveAssistant(user.id, SENSITIVE_REPLY, { conversationId: context.conversation.id });
    contextEngine.markProcessed(messageId, 'blocked_sensitive');
    logger.warn('conversation', `رسالة حساسة محجوبة للمستخدم ${telegramId}`);
    return { action: 'reply', user, reply, sensitive: true, messageId };
  }

  const forgetQuery = parseForgetCommand(messageText);
  if (forgetQuery) {
    const result = memory.forgetMemories(user.id, forgetQuery);
    const reply = result.deleted
      ? `تم حذف ${result.deleted} من عناصر الذاكرة المطابقة.`
      : 'لم أجد عنصر ذاكرة مطابقاً لطلب الحذف.';
    const safeReply = saveAssistant(user.id, reply, { conversationId: context.conversation.id });
    contextEngine.markProcessed(messageId, 'answered');
    return { action: 'reply', user, reply: safeReply, messageId, memoryDeleted: result.deleted };
  }

  const videoLink = videoTool.findLink(messageText);
  if (isImage) return handleImage({ user, telegramId, messageText, recent: context.recent, media, context, messageId });
  if (isVideo) return handleVideo({ user, telegramId, messageText, recent: context.recent, media, link: videoLink, context, messageId });
  if (videoLink) return handleVideo({ user, telegramId, messageText, recent: context.recent, link: videoLink, context, messageId });

  // An explicit memory request gets a truthful deterministic response while the
  // proposal remains subject to the configured review policy.
  if (memory.detectExplicitConsent(messageText) && memory.extractCandidates(messageText).length) {
    const update = updateMemorySafely(user.id, messageText, '', { userConsent: true, messageId, sourceRef: messageReference(messageId) });
    const pending = update && update.proposals > 0;
    const reply = pending
      ? 'سجلت اقتراح ذاكرة وسيراجع قبل اعتماده.'
      : 'تم تسجيل طلبك لحفظ المعلومة.';
    const safeReply = saveAssistant(user.id, reply, { conversationId: context.conversation.id });
    contextEngine.markProcessed(messageId, 'answered');
    return { action: 'reply', user, reply: safeReply, messageId, memoryUpdate: update };
  }

  const activeMemories = context.relevantMemories.length ? context.relevantMemories : context.memories;
  const systemPrompt = personality.buildSystemPrompt(user, activeMemories, context.recent, context);
  const history = context.recent
    .filter((message) => ['user', 'assistant', 'model'].includes(message.role))
    .map((message) => ({ role: message.role === 'user' ? 'user' : 'assistant', text: message.text }));

  let reply;
  let processingError = null;
  try {
    reply = await gemini.generate(systemPrompt, messageText, history, { userId: user.id });
  } catch (e) {
    processingError = e.message;
    logger.error('conversation', `فشل توليد الرد: ${e.message}`);
    reply = 'عذراً، واجهت مشكلة مؤقتة. حاول مرة ثانية بعد قليل.';
  }

  reply = saveAssistant(user.id, reply, { conversationId: context.conversation.id });
  updateMemorySafely(user.id, messageText, reply, { messageId, sourceRef: messageReference(messageId) });
  contextEngine.markProcessed(messageId, processingError ? 'answered_with_error' : 'answered', { processing_error: processingError });
  return { action: 'reply', user, reply, messageId, processingError };
}

module.exports = {
  handleIncoming,
  saveAssistant,
  parseForgetCommand,
};
