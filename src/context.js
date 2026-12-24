'use strict';
/**
 * Conversation context assembly and topic tracking.
 * Only a bounded recent window and relevant memories are sent to the model.
 */
const db = require('./db');
const memory = require('./memory');

function inferTopic(text, candidates = []) {
  const value = String(text || '').trim();
  let match = value.match(/(?:نتحدث عن|نتكلم عن|موضوع|الموضوع)\s*[:：]?\s*(.+)/i);
  if (match && match[1].trim()) {
    const title = match[1].trim().slice(0, 160);
    return { topicKey: `custom:${title.toLowerCase()}`, title };
  }
  if (/(?:المشروع|مشروعي|أعمل على|اعمل على)/i.test(value)) return { topicKey: 'project', title: 'المشروع' };
  if (/(?:الدراسة|المدرسة|الجامعة|امتحان)/i.test(value)) return { topicKey: 'study', title: 'الدراسة' };
  if (/(?:العائلة|أمي|ابي|أبي|أختي|اختي)/i.test(value)) return { topicKey: 'family', title: 'العائلة' };
  const categories = new Set((candidates || []).map((item) => item.category));
  if (categories.has('interest')) return { topicKey: 'interest', title: 'الاهتمامات' };
  if (categories.has('event')) return { topicKey: 'event', title: 'حدث سابق' };
  return { topicKey: 'general', title: 'محادثة عامة' };
}

function loadContext(userId, currentText = '', telegramChatId = null) {
  const user = db.getUserById(userId);
  if (!user) return null;
  const memoryContext = memory.getContextForUser(userId, currentText);
  const relationship = db.getRelationship(userId);
  const initiative = db.getInitiativePreferences(userId);
  const topics = db.getOpenTopics(userId, 20);
  const conversation = db.ensureConversation(userId, telegramChatId);
  const words = String(currentText || '').toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((word) => word.length > 1);
  const rankedTopics = topics.map((topic) => {
    const title = String(topic.title || '').toLowerCase();
    const score = words.reduce((sum, word) => sum + (title.includes(word) ? 1 : 0), 0);
    return { ...topic, relevance: score };
  }).sort((a, b) => b.relevance - a.relevance || String(b.updated_at).localeCompare(String(a.updated_at)));
  return {
    user,
    conversation,
    relationship,
    initiative,
    memories: memoryContext.memories,
    relevantMemories: memoryContext.relevantMemories,
    recent: memoryContext.recent,
    topics: rankedTopics.slice(0, 10),
    openTopics: rankedTopics,
    unanswered: db.getUnansweredMessages(userId, 10),
    lastInteractionAt: user.last_seen || user.last_conversation_at || null,
  };
}

function trackIncomingMessage(userId, messageId, text, messageType = 'text', telegramChatId = null) {
  const conversation = db.ensureConversation(userId, telegramChatId);
  const candidates = memory.extractCandidates(text);
  const topic = inferTopic(text, candidates);
  db.upsertTopic(userId, {
    topicKey: topic.topicKey,
    title: topic.title,
    status: 'open',
    conversationId: conversation.id,
    lastMessageId: messageId,
    telegramChatId,
  });
  const user = db.getUserById(userId);
  if (user) {
    db.updateUserField(user.telegram_id, 'last_topic', topic.title);
    db.updateUserField(user.telegram_id, 'last_conversation_at', new Date().toISOString());
  }
  db.recordInteractionEvent(userId, 'message', { messageId, messageType, conversationId: conversation.id });
  return { conversation, topic };
}

function markProcessed(messageId, status = 'answered', fields = {}) {
  return db.updateMessageProcessing(messageId, { processing_status: status, ...fields });
}

function markToolPending(messageId, toolName) {
  return db.updateMessageProcessing(messageId, { processing_status: 'tool_pending', tool_name: toolName });
}

module.exports = { inferTopic, loadContext, trackIncomingMessage, markProcessed, markToolPending };
