'use strict';
/**
 * PROJECT L — نظام تسجيل موحد
 * يكتب إلى Console (للوحة Pterodactyl) وإلى ملفات logs/ بصيغة JSON Lines.
 * المستويات: debug < info < warn < error
 */
const fs = require('fs');
const path = require('path');
const { config } = require('./config');

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const currentLevel = LEVELS[config.logLevel] !== undefined ? LEVELS[config.logLevel] : 1;

let appStream = null;
let errorStream = null;

function ensureStreams() {
  if (!config.logToFile) return;
  try {
    fs.mkdirSync(config.logsDir, { recursive: true });
    if (!appStream) appStream = fs.createWriteStream(path.join(config.logsDir, 'app.log'), { flags: 'a' });
    if (!errorStream) errorStream = fs.createWriteStream(path.join(config.logsDir, 'errors.log'), { flags: 'a' });
  } catch (e) {
    // لا نفشل النظام بسبب السجلات
    console.error('[logger] تعذر فتح ملفات السجل:', e.message);
  }
}

function timestamp() {
  return new Date().toISOString();
}

function write(level, tag, message, extra) {
  if (LEVELS[level] < currentLevel) return;
  let extraValue = extra;
  if (extra !== undefined && typeof extra !== 'string') {
    try { extraValue = JSON.stringify(extra); } catch (e) { extraValue = String(extra); }
  }
  const entry = {
    timestamp: timestamp(),
    level,
    tag,
    message: String(message ?? ''),
    ...(extraValue !== undefined ? { extra: extraValue } : {}),
  };
  const line = `[${entry.timestamp}] [${level.toUpperCase()}] [${tag}] ${entry.message}${extraValue ? ' ' + extraValue : ''}`;
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
  ensureStreams();
  // JSON Lines makes the file logs machine-readable while Console stays human-friendly.
  const structuredLine = JSON.stringify(entry) + '\n';
  if (appStream) appStream.write(structuredLine);
  if ((level === 'error' || level === 'warn') && errorStream) errorStream.write(structuredLine);
}

const logger = {
  debug: (tag, msg, extra) => write('debug', tag, msg, extra),
  info: (tag, msg, extra) => write('info', tag, msg, extra),
  warn: (tag, msg, extra) => write('warn', tag, msg, extra),
  error: (tag, msg, extra) => write('error', tag, msg, extra),
  close() {
    if (appStream) { appStream.end(); appStream = null; }
    if (errorStream) { errorStream.end(); errorStream = null; }
  },
};

module.exports = logger;
