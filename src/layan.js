'use strict';
/**
 * PROJECT L — حساب ليان (User Account عبر GramJS)
 * يستقبل الرسائل كحساب حقيقي، يمررها لمحرك المحادثة، ويرسل الردود.
 * الجلسة تُحفظ في data/session.txt (لا تُرفع إلى GitHub).
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { TelegramClient } = require('telegram');
const { NewMessage } = require('telegram/events');
const { StringSession } = require('telegram/sessions');
const { Api } = require('telegram/tl');
const { config } = require('./config');
const logger = require('./logger');
const conversation = require('./conversation');
// LAYAN 2.0: response timing, typing indicator, per-chat queue.
const chatQueue = require('./timing/chatQueue');
const typingManager = require('./timing/typingManager');
const responseTiming = require('./timing/responseTiming');
// LAYAN 3.1: per-stage timing (durations only, never content).
const responseMetrics = require('./core/responseMetrics');

let client = null;
let running = false;
let authInterface = null;

function sessionFilePath() {
  return path.join(config.dataDir, 'session.txt');
}

function loadSession() {
  if (config.telegramSession && config.telegramSession.trim()) return config.telegramSession.trim();
  try {
    const p = sessionFilePath();
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  } catch (e) {
    logger.warn('layan', `تعذر قراءة الجلسة المحفوظة: ${e.message}`);
  }
  return '';
}

function saveSession(session) {
  if (!session) return;
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(sessionFilePath(), session, { mode: 0o600 });
    // Ensure an existing file also receives restrictive permissions.
    fs.chmodSync(sessionFilePath(), 0o600);
    logger.info('layan', 'تم حفظ الجلسة في data/session.txt');
  } catch (e) {
    logger.error('layan', `تعذر حفظ الجلسة: ${e.message}`);
  }
}

function closeAuthInput() {
  if (authInterface) {
    authInterface.close();
    authInterface = null;
  }
}

function consoleInputError(message) {
  const error = new Error(message);
  error.consoleInputError = true;
  return error;
}

function ask(questionText) {
  if (process.stdin.destroyed || process.stdin.readable === false) {
    return Promise.reject(consoleInputError('Console input is unavailable. Set TELEGRAM_SESSION or restart with Console input.'));
  }
  if (!authInterface) {
    authInterface = readline.createInterface({ input: process.stdin, output: process.stdout });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      reject(consoleInputError('Console input closed before login completed.'));
    };
    authInterface.once('close', onClose);
    try {
      authInterface.question(questionText, (answer) => {
        if (settled) return;
        settled = true;
        authInterface.removeListener('close', onClose);
        resolve(answer.trim());
      });
    } catch (e) {
      settled = true;
      authInterface.removeListener('close', onClose);
      reject(consoleInputError(`Unable to read Console input: ${e.message}`));
    }
  });
}

function getSenderDetails(message) {
  return message.getSender().then((sender) => {
    const rawSenderId = sender && sender.id != null
      ? sender.id
      : (message.senderId && message.senderId.id != null ? message.senderId.id : message.senderId);
    const telegramId = Number(rawSenderId);
    if (!Number.isSafeInteger(telegramId)) return null;
    return {
      sender,
      telegramId,
      username: sender && sender.username ? sender.username : null,
      displayName: sender
        ? ([sender.firstName, sender.lastName].filter(Boolean).join(' ') || null)
        : null,
    };
  });
}

/**
 * LAYAN 3.1 — extract the exact message the sender replied to (GramJS
 * reply), so short follow-ups bind to the right message. Best-effort:
 * any failure returns null and conversation falls back to recent context.
 */
async function getReplyTarget(message) {
  try {
    const replyMsgId = message.replyToMsgId != null
      ? message.replyToMsgId
      : (message.replyTo && message.replyTo.replyToMsgId != null ? message.replyTo.replyToMsgId : null);
    if (replyMsgId == null) return null;
    let replied = null;
    if (typeof message.getReplyMessage === 'function') {
      replied = await message.getReplyMessage();
    }
    return {
      telegramMessageId: replyMsgId,
      text: replied ? String(replied.text || '') : '',
    };
  } catch (e) {
    return null;
  }
}

function getTelegramChatId(message) {
  const raw = message.chatId && message.chatId.id != null
    ? message.chatId.id
    : (message.chat && message.chat.id != null ? message.chat.id : null);
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

function isFileMediaMessage(message) {
  return Boolean(
    message.media &&
    (message.media instanceof Api.MessageMediaPhoto || message.media instanceof Api.MessageMediaDocument)
  );
}

function getMedia(message, telegramClient) {
  // Do not mistake a webpage link-preview image for an uploaded image/video.
  if (!isFileMediaMessage(message)) return null;
  let file = null;
  try { file = message.file; } catch (e) { /* invalid media metadata */ }
  const mimeType = file && file.mimeType ? String(file.mimeType).toLowerCase() : '';
  const isPhoto = message.media instanceof Api.MessageMediaPhoto;
  const isImage = isPhoto || mimeType.startsWith('image/');
  const isAudio = !isImage && (mimeType.startsWith('audio/') || Boolean(message.voice) || Boolean(message.audio));
  const isVideo = !isImage && !isAudio && mimeType.startsWith('video/');
  if (!isImage && !isVideo && !isAudio) return null;
  const declaredSize = file && file.size != null ? Number(file.size) : null;
  return {
    kind: isAudio ? 'audio' : (isVideo ? 'video' : 'image'),
    mimeType: mimeType || (isAudio ? 'audio/ogg' : (isVideo ? 'video/mp4' : 'image/jpeg')),
    size: Number.isFinite(declaredSize) && declaredSize > 0 ? declaredSize : null,
    // Lazy download: pending users must not trigger a media download before approval.
    download: () => telegramClient.downloadMedia(message),
  };
}

function registerMessageHandler(telegramClient) {
  telegramClient.addEventHandler(async (event) => {
    try {
      const message = event.message;
      if (!message || message.out) return;
      // Phase 1 responds in private conversations only, never in groups/channels.
      if (message.isPrivate === false) return;

      const details = await getSenderDetails(message);
      if (!details) {
        logger.warn('layan', 'تم تجاهل رسالة لأن معرف المرسل غير معروف');
        return;
      }
      const { sender, telegramId, username, displayName } = details;
      const media = getMedia(message, telegramClient);
      const hasText = Boolean(message.text);
      if (!hasText && !media) {
        if (message.media) {
          logger.info('layan', 'وسائط غير مدعومة حالياً — لم يتم تنزيلها أو تحليلها');
        }
        return;
      }
      // A caption on an unsupported file media message is not treated as text.
      // Webpage link previews still allow the accompanying text to be handled.
      if (message.media && !media && isFileMediaMessage(message)) {
        logger.info('layan', 'وسائط غير مدعومة حالياً — تم تجاهل الرسالة');
        return;
      }

      const text = String(message.text || '');
      const messageType = media ? media.kind : 'text';
      // Do not write message contents to logs; they may contain secrets.
      logger.info('layan', `رسالة ${messageType} من ${telegramId} (${text.length} حروف نص)`);

      const chatId = getTelegramChatId(message);
      // LAYAN 3.1: metrics timer starts at receipt (before any queue wait).
      const metricsTimer = responseMetrics.createTimer();
      // LAYAN 3.1: resolve the replied-to message (if any) before enqueue.
      const replyTarget = await getReplyTarget(message);
      // LAYAN 3.0: record the arrival BEFORE enqueueing so a running task can
      // detect new input and stop sending stale reply parts.
      chatQueue.noteIncoming(chatId, telegramId);
      // LAYAN 2.0: serialize per chat so responses never overlap, start the
      // typing indicator, measure processing time, then apply the remaining
      // configured delay before sending.
      try {
      await chatQueue.enqueue(chatId, telegramId, async (abortToken) => {
        metricsTimer.add('queueWait', responseMetrics.now() - metricsTimer.start);
        const incomingSnapshot = chatQueue.incomingSnapshot(chatId, telegramId);
        const newIncomingCheck = () => chatQueue.hasNewIncoming(chatId, telegramId, incomingSnapshot);
        const typing = typingManager.startTyping(
          typingManager.gramJsTypingAdapter(telegramClient, Api),
          chatId != null ? chatId : telegramId,
        );
        const startedAt = Date.now();
        try {
          const result = await conversation.handleIncoming({
            telegramId,
            username,
            displayName,
            text,
            messageType,
            telegramMessageId: message.id,
            telegramChatId: chatId,
            media,
            abortToken,
            newIncomingCheck,
            replyTarget,
            // LAYAN 3.0: each reply part becomes a REAL separate Telegram
            // message, sent in order. Parts already validated/persisted by
            // the conversation engine before this callback runs.
            sendPart: async (part, index) => {
              // LAYAN 3.1: artificial delays are cancellable — if the person
              // writes again (or the queue aborts) the pause ends early
              // instead of running to completion and sending stale parts.
              const shouldCancelDelay = () => abortToken.aborted || newIncomingCheck();
              if (index === 0) {
                // Delay once, before the FIRST part only; processing time
                // already spent counts toward the category band.
                const processingMs = Date.now() - startedAt;
                const category = responseTiming.categoryFor(text, Boolean(media));
                const remaining = responseTiming.remainingDelay(category, processingMs);
                if (remaining > 0) {
                  const delayStartedAt = responseMetrics.now();
                  await responseTiming.sleepCancellable(remaining, shouldCancelDelay);
                  metricsTimer.add('artificialDelay', responseMetrics.now() - delayStartedAt);
                }
              } else if (index > 0) {
                // Natural pause between separate messages (700–1800ms band
                // × multiplier). If a newer message arrived meanwhile,
                // skip this now-stale part silently — the next queued task
                // answers with fresh context.
                const pause = responseTiming.betweenPartsDelay();
                if (pause > 0) {
                  const pauseStartedAt = responseMetrics.now();
                  const cancelled = await responseTiming.sleepCancellable(pause, shouldCancelDelay);
                  metricsTimer.add('artificialDelay', responseMetrics.now() - pauseStartedAt);
                  if (cancelled) return;
                }
              }
              const target = sender || telegramId;
              const sendStartedAt = responseMetrics.now();
              await telegramClient.sendMessage(target, { message: part.text });
              metricsTimer.add('telegramSend', responseMetrics.now() - sendStartedAt);
              logger.info('layan', `أرسل جزء ${index + 1} إلى ${telegramId}`);
            },
          });

          if (result.action === 'pending') {
            if (global.__notifyAdmins) {
              await global.__notifyAdmins(
                `🆕 طلب جديد بانتظار الموافقة:\n👤 ${displayName || username || telegramId}\n🆔 ${telegramId}`
              );
            }
            return; // لا رد قبل الموافقة
          }
          if (result.action === 'blocked' || result.action === 'paused') return;
          // Parts were already delivered live through sendPart. If no sendPart
          // path executed (e.g. callers without hooks), send the joined reply.
          if (result.action === 'reply' && !result.messages && result.reply) {
            const processingMs = Date.now() - startedAt;
            const category = responseTiming.categoryFor(text, Boolean(media));
            const remaining = responseTiming.remainingDelay(category, processingMs);
            if (remaining > 0) {
              const delayStartedAt = responseMetrics.now();
              await responseTiming.sleepCancellable(remaining, () => abortToken.aborted);
              metricsTimer.add('artificialDelay', responseMetrics.now() - delayStartedAt);
            }
            const sendStartedAt = responseMetrics.now();
            await telegramClient.sendMessage(sender || telegramId, { message: result.reply });
            metricsTimer.add('telegramSend', responseMetrics.now() - sendStartedAt);
          }
          // Merge engine-stage durations (contextLoad/promptBuild/gemini)
          // measured inside conversation.handleIncoming.
          if (result.metrics) {
            for (const [stage, ms] of Object.entries(result.metrics)) {
              if (stage !== 'totalMs') metricsTimer.add(stage.replace(/Ms$/, ''), ms);
            }
          }
        } finally {
          // Reliable cleanup: typing always stops, even on errors.
          typing.stop();
          // LAYAN 3.1: durations-only timing line (no content/secrets).
          responseMetrics.logSummary(metricsTimer, 'layan', { telegramId });
        }
      }, {
        // LAYAN 3.1: GramJS redelivery protection per Telegram message id.
        dedupeKey: message.id != null ? `${chatId}:${telegramId}:${message.id}` : null,
      });
      } catch (queueError) {
        if (['QUEUE_FULL', 'DUPLICATE_MESSAGE', 'QUEUE_TIMEOUT'].includes(queueError && queueError.code)) {
          logger.warn('layan', `طابور: ${queueError.code} لرسالة من ${telegramId}`);
        } else {
          throw queueError;
        }
      }
    } catch (e) {
      logger.error('layan', `خطأ في معالجة رسالة: ${e.message}`);
    }
  }, new NewMessage({ incoming: true }));
}

async function startLayan() {
  if (!config.telegramApiId || !config.telegramApiHash) {
    logger.warn('layan', 'TELEGRAM_API_ID/HASH غير مضبوطة — حساب ليان متوقف (وضع الإدارة فقط)');
    return null;
  }

  const session = loadSession();
  try {
    // A string must be wrapped in StringSession; passing it directly makes
    // GramJS treat it as a StoreSession name instead of an auth session.
    client = new TelegramClient(new StringSession(session), config.telegramApiId, config.telegramApiHash, {
      connectionRetries: 5,
    });
  } catch (e) {
    logger.error('layan', `جلسة Telegram غير صالحة: ${e.message}`);
    client = null;
    return null;
  }

  const authParams = {
    phoneNumber: async () => config.telegramPhone || ask('رقم هاتف حساب ليان: '),
    phoneCode: async () => ask('رمز التحقق الذي وصلك من Telegram: '),
    password: async () => ask('كلمة مرور التحقق ثنائي الخطوات (إذا طُلب): '),
    firstAndLastNames: async () => [
      await ask('الاسم الأول للحساب الجديد: '),
      await ask('الاسم الأخير (يمكن تركه فارغاً): '),
    ],
    onError: (err) => {
      const message = err && (err.errorMessage || err.message) ? (err.errorMessage || err.message) : String(err);
      logger.error('layan', `خطأ تسجيل الدخول: ${message}`);
      // Stop only when Console input itself failed; Telegram validation errors
      // can be corrected and retried by GramJS.
      return Boolean(err && err.consoleInputError);
    },
  };

  try {
    await client.start(authParams);
    const newSession = await client.session.save();
    if (newSession) saveSession(newSession);
    const me = await client.getMe();
    if (!me) throw new Error('Telegram returned no account information');
    running = true;
    registerMessageHandler(client);
    logger.info('layan', `ليان متصلة: ${me.firstName || ''} (@${me.username || 'بدون يوزر'})`);
    return client;
  } catch (e) {
    logger.error('layan', `تعذر الاتصال بحساب ليان: ${e.message}`);
    logger.warn('layan', 'إذا كانت الجلسة جديدة، أدخل رقم الهاتف ورمز التحقق في Console عند ظهور المطالبة');
    running = false;
    try { await client.disconnect(); } catch (disconnectError) { /* ignore */ }
    client = null;
    return null;
  } finally {
    closeAuthInput();
  }
}

async function stopLayan() {
  closeAuthInput();
  running = false;
  try { chatQueue.shutdown(); } catch (e) { /* ignore */ }
  if (client) {
    const currentClient = client;
    client = null;
    try { await currentClient.disconnect(); } catch (e) { /* ignore */ }
  }
}

function isRunning() { return running; }

async function sendMessage(telegramId, text) {
  if (!client || !running) throw new Error('حساب ليان غير متصل');
  return client.sendMessage(telegramId, { message: String(text || '') });
}

module.exports = { startLayan, stopLayan, isRunning, sendMessage, getReplyTarget };
