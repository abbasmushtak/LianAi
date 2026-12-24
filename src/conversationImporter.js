'use strict';
/**
 * Two-stage import of conversations supplied by an administrator.
 * Analysis is side-effect free. Commit requires an authorized admin and keeps
 * imported memory proposals in the review queue. Telegram-export-specific
 * formats remain D-03; JSON, CSV and explicitly delimited text are supported.
 */
const crypto = require('crypto');
const db = require('./db');
const memory = require('./memory');
const contextEngine = require('./context');

function parseCsvLine(line) {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') { cell += '"'; index++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) { cells.push(cell); cell = ''; }
    else cell += char;
  }
  cells.push(cell);
  return cells.map((value) => value.trim());
}

function parseCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) return [];
  const headers = parseCsvLine(lines[0]).map((header) => header.toLowerCase());
  return lines.slice(1).map((line) => {
    const values = parseCsvLine(line);
    const row = {};
    headers.forEach((header, index) => { row[header] = values[index] || ''; });
    return row;
  });
}

function parsePlainText(text) {
  return String(text).split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    const parts = line.split(/\s+\|\s+|\s+—\s+/);
    if (parts.length >= 3) return { timestamp: parts[0], from: parts[1], to: parts[2], text: parts.slice(3).join(' — ') };
    if (parts.length === 2) return { from: parts[0], text: parts[1] };
    return { text: line };
  });
}

function parseImport(input, options = {}) {
  let rows;
  if (Buffer.isBuffer(input)) input = input.toString('utf8');
  if (Array.isArray(input)) rows = input;
  else if (input && typeof input === 'object' && Array.isArray(input.messages)) rows = input.messages;
  else if (typeof input === 'string') {
    const value = input.trim();
    if (!value) throw new Error('ملف المحادثة فارغ');
    if (value.startsWith('[') || value.startsWith('{')) {
      const parsed = JSON.parse(value);
      rows = Array.isArray(parsed) ? parsed : parsed.messages;
      if (!Array.isArray(rows)) throw new Error('JSON يجب أن يحتوي على مصفوفة messages');
    } else if (options.format === 'csv' || /^timestamp\s*,|^date\s*,|^from\s*,/i.test(value)) rows = parseCsv(value);
    else rows = parsePlainText(value);
  } else throw new Error('صيغة المحادثة غير مدعومة');
  if (!Array.isArray(rows)) throw new Error('لا توجد رسائل في الملف');
  return rows.map((row, index) => ({
    ...row,
    text: String(row.text ?? row.message ?? row.content ?? '').trim(),
    _index: index,
  })).filter((row) => row.text);
}

function identifiers(value) {
  if (value == null) return new Set();
  if (typeof value === 'object') {
    return new Set([value.id, value.telegramId, value.telegram_id, value.username, value.displayName, value.firstName, value.lastName]
      .filter((item) => item != null && item !== '').map(String));
  }
  return new Set([String(value)]);
}

function matchesAny(value, set) {
  const ids = identifiers(value);
  for (const id of ids) if (set.has(id)) return true;
  return false;
}

function normalizeMessages(rows, options = {}) {
  const target = new Set([
    ...identifiers(options.telegramId), ...identifiers(options.userId),
    ...identifiers(options.username), ...identifiers(options.displayName),
  ].filter(Boolean));
  const other = new Set([...identifiers(options.otherParty), ...identifiers(options.otherUsername)].filter(Boolean));
  const assistant = new Set([...identifiers(options.assistantParty), ...identifiers(options.assistantUsername)].filter(Boolean));
  return rows.map((row, index) => {
    const sender = row.from ?? row.sender ?? row.author ?? row.senderId ?? row.user ?? row.role;
    const recipient = row.to ?? row.recipient ?? row.chat ?? null;
    let role;
    if (matchesAny(sender, target)) role = 'user';
    else if (matchesAny(sender, assistant)) role = 'assistant';
    else if (matchesAny(sender, other) || (matchesAny(recipient, target) && sender != null)) role = 'other';
    else {
      const explicit = String(row.role || '').toLowerCase();
      role = ['user', 'assistant', 'model', 'other', 'unknown'].includes(explicit)
        ? (explicit === 'model' ? 'assistant' : explicit)
        : 'unknown';
    }
    const rawDate = row.timestamp ?? row.date ?? row.created_at ?? row.createdAt ?? null;
    const parsedDate = rawDate ? new Date(rawDate) : null;
    return {
      index,
      role,
      text: String(row.text || '').slice(0, 8000),
      messageType: String(row.messageType || row.type || 'text').slice(0, 50),
      telegramMessageId: row.telegramMessageId ?? row.message_id ?? row.id ?? null,
      timestamp: parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : null,
      sender: sender == null ? null : String(sender).slice(0, 200),
      recipient: recipient == null ? null : String(recipient).slice(0, 200),
    };
  }).sort((a, b) => {
    if (a.timestamp && b.timestamp) return a.timestamp.localeCompare(b.timestamp) || a.index - b.index;
    return a.index - b.index;
  });
}

function analyzeWritingStyle(messages, role = 'user') {
  const own = messages.filter((message) => message.role === role);
  const lengths = own.map((message) => message.text.length);
  const words = own.join(' ').split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
  const frequencies = new Map();
  for (const word of words) frequencies.set(word, (frequencies.get(word) || 0) + 1);
  const commonWords = [...frequencies.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([word, count]) => ({ word, count }));
  return {
    messageCount: own.length,
    averageLength: lengths.length ? Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length) : 0,
    questionRatio: own.length ? Number((own.filter((message) => message.text.includes('؟') || message.text.includes('?')).length / own.length).toFixed(2)) : 0,
    emojiCount: (own.join(' ').match(/\p{Extended_Pictographic}/gu) || []).length,
    commonWords,
    note: 'وصف أسلوبي إحصائي فقط وليس تشخيصاً نفسياً أو اجتماعياً',
  };
}

function analyzeTopics(messages) {
  const counts = new Map();
  let lastTopic = null;
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const topic = contextEngine.inferTopic(message.text, memory.extractCandidates(message.text));
    const key = topic.topicKey;
    const current = counts.get(key) || { topicKey: key, title: topic.title, count: 0, lastMessageIndex: message.index };
    current.count++;
    current.lastMessageIndex = message.index;
    counts.set(key, current);
    lastTopic = current;
  }
  const topics = [...counts.values()].map((topic) => ({
    ...topic,
    status: 'open',
  }));
  return { topics, lastTopic: lastTopic ? lastTopic.title : null };
}

function analyzeImport(input, options = {}) {
  const rows = parseImport(input, options);
  const messages = normalizeMessages(rows, options);
  const ownMessages = messages.filter((message) => message.role === 'user');
  const memoryDrafts = [];
  for (const message of ownMessages) {
    for (const item of memory.extractCandidates(message.text)) {
      memoryDrafts.push({
        ...item,
        sourceRef: `import-message:${message.index}`,
        eventDate: message.timestamp || item.eventDate || null,
        messageIndex: message.index,
      });
    }
  }
  const topicAnalysis = analyzeTopics(messages);
  const unknown = messages.filter((message) => message.role === 'unknown').length;
  return {
    format: options.format || 'auto',
    telegramId: options.telegramId ?? null,
    username: options.username || null,
    displayName: options.displayName || null,
    preferredName: options.preferredName || null,
    messages,
    messageCount: messages.length,
    ownMessageCount: ownMessages.length,
    unknownPartyCount: unknown,
    writingStyle: analyzeWritingStyle(messages, 'user'),
    writingStyles: {
      user: analyzeWritingStyle(messages, 'user'),
      other: analyzeWritingStyle(messages, 'other'),
    },
    topics: topicAnalysis.topics,
    lastTopic: topicAnalysis.lastTopic,
    memoryDrafts,
    warnings: [
      ...(unknown ? [`هناك ${unknown} رسالة بدون طرف محدد؛ لم تُستخدم لاستخراج ذاكرة`] : []),
      ...(options.telegramExport ? ['صيغ تصدير Telegram الخاصة تحتاج مراجعة D-03 قبل الاعتماد'] : []),
      'المراجعة الإدارية مطلوبة قبل إنشاء الملف أو اعتماد الذاكرة',
    ],
  };
}

function requireAdmin(adminId) {
  if (!db.isAdminUser(adminId)) {
    const error = new Error('صلاحيات المشرف مطلوبة لاستيراد محادثة');
    error.code = 'PERMISSION_DENIED';
    throw error;
  }
}

function commitImport(draft, options = {}) {
  if (!draft || !Array.isArray(draft.messages)) throw new Error('مسودة الاستيراد غير صالحة');
  requireAdmin(options.adminId);
  if (!draft.telegramId && !options.telegramId) throw new Error('معرف المستخدم غير موجود في المسودة');
  const telegramId = Number(options.telegramId || draft.telegramId);
  let user = db.getUserByTelegramId(telegramId);
  if (user && options.approveUser && user.status === 'PENDING') {
    db.setUserStatus(telegramId, 'APPROVED');
    user = db.getUserByTelegramId(telegramId);
  }
  if (!user) {
    user = db.createUser({
      telegramId,
      username: options.username || draft.username || null,
      displayName: options.displayName || draft.displayName || null,
      preferredName: options.preferredName || draft.preferredName || null,
      status: options.approveUser ? 'APPROVED' : 'PENDING',
    });
  }
  const batchId = `import-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const summary = {
    messageCount: draft.messageCount,
    ownMessageCount: draft.ownMessageCount,
    topics: draft.topics,
    lastTopic: draft.lastTopic,
    memoryDraftCount: draft.memoryDrafts.length,
    writingStyle: draft.writingStyle,
  };
  db.createImportBatch(batchId, user.id, summary, options.adminId);
  const conversation = db.ensureConversation(user.id, options.telegramChatId || null);
  const memoryIds = [];
  for (const message of draft.messages) {
    db.saveMessage(user.id, message.role, message.text, message.messageType, message.telegramMessageId, {
      conversationId: conversation.id,
      createdAt: message.timestamp || new Date().toISOString(),
      processingStatus: 'imported',
      resultSummary: message.sender ? 'imported sender metadata' : null,
    });
  }
  for (const topic of draft.topics || []) {
    db.upsertTopic(user.id, {
      topicKey: topic.topicKey, title: topic.title, status: topic.status || 'open', conversationId: conversation.id,
    });
  }
  for (const item of draft.memoryDrafts || []) {
    const memoryId = db.saveMemory(user.id, {
      layer: item.layer, category: item.category, content: item.content, source: 'import',
      confidence: item.confidence, isExplicit: true, needsReview: true, verified: false,
      userConsent: false, consentStatus: 'pending', reviewStatus: 'pending',
      eventDate: item.eventDate || null, importBatchId: batchId,
      metadata: { importBatchId: batchId, messageIndex: item.messageIndex, imported: true },
      sourceRef: item.sourceRef,
    });
    db.createMemoryReview(memoryId, user.id, 'محتوى مستورد بانتظار مراجعة المشرف');
    memoryIds.push(memoryId);
  }
  db.updateImportBatch(batchId, { status: 'committed', reviewed_at: new Date().toISOString(), summary_json: {
    ...summary, committedMessages: draft.messages.length, committedMemories: memoryIds.length,
  } });
  db.audit(options.adminId, 'conversation.import', `batch=${batchId}; user_id=${user.id}; messages=${draft.messages.length}`);
  return { batchId, user, conversationId: conversation.id, messageCount: draft.messages.length, memoryIds };
}

module.exports = {
  parseImport,
  normalizeMessages,
  analyzeWritingStyle,
  analyzeImport,
  commitImport,
};
