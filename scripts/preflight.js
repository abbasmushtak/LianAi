'use strict';
/**
 * PROJECT L — فحص جاهزية النشر (preflight)
 *
 * يتحقق من بيئة التشغيل دون طباعة أي قيم سرية: يطبع وجود/عدد الإعدادات فقط.
 * الاستخدام:
 *   npm run preflight          # أخطاء حرجة فقط تسبب exit 1
 *   node scripts/preflight.js --strict   # أي تحذير أيضاً يسبب خروجاً غير صفري (2)
 *
 * لا يفتح قاعدة البيانات ولا يغيّر أي ملف؛ عند وجود قاعدة بيانات يفحص
 * ترويستها (SQLite header) فقط، ويتحقق من قابلية كتابة مجلدها.
 */
const fs = require('fs');
const path = require('path');
const { config, validate } = require('../src/config');

const MIN_NODE = [22, 5, 0]; // node:sqlite يتطلب >= 22.5
const TARGET_NODE = [25, 9, 0]; // هدف الاستضافة SlimeHost/Pterodactyl (D-17)
const SQLITE_HEADER = 'SQLite format 3\0';

function parseNodeVersion(version) {
  const match = String(version || '').match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function databaseDirectoryWritable(dbPath) {
  // مجلد غير موجود بعد يعني أن التشغيل سينشئه؛ نتحقق من أقرب أب موجود.
  let dir = path.dirname(dbPath);
  while (!fs.existsSync(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch (e) {
    return false;
  }
}

function databaseFileLooksValid(dbPath) {
  const handle = fs.openSync(dbPath, 'r');
  try {
    const buffer = Buffer.alloc(SQLITE_HEADER.length);
    const read = fs.readSync(handle, buffer, 0, buffer.length, 0);
    return read === buffer.length && buffer.toString('utf8') === SQLITE_HEADER;
  } finally {
    fs.closeSync(handle);
  }
}

function runChecks() {
  const errors = [];
  const warnings = [];
  const info = [];

  // --- إصدار Node ---
  const nodeVersion = parseNodeVersion(process.version);
  if (!nodeVersion || compareVersions(nodeVersion, MIN_NODE) < 0) {
    errors.push(`إصدار Node الحالي ${process.version} أقل من الحد الأدنى ${MIN_NODE.join('.')} المطلوب لـ node:sqlite`);
  } else if (compareVersions(nodeVersion, TARGET_NODE) !== 0) {
    warnings.push(`إصدار Node الحالي ${process.version} يختلف عن هدف الاستضافة ${TARGET_NODE.join('.')} (D-17) — تم التحقق محلياً من 22.22.3 و25.9.0`);
  } else {
    info.push(`إصدار Node ${process.version} مطابق لهدف الاستضافة (D-17)`);
  }

  // --- تحذيرات الإعدادات من config.validate (بدون قيم سرية) ---
  for (const warning of validate()) warnings.push(warning);

  // --- مفتاح التشفير: طول فقط، لا قيمة ---
  if (config.dataEncryptionKey && config.dataEncryptionKey.length < 32) {
    warnings.push('DATA_ENCRYPTION_KEY قصير (أقل من 32 حرفاً) — استخدم قيمة عشوائية طويلة للإنتاج');
  }

  // --- ملف الشخصية ---
  try {
    const parsed = JSON.parse(fs.readFileSync(config.personalityPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push('ملف الشخصية personality.json لا يحتوي كائناً صالحاً');
    } else {
      info.push('ملف الشخصية personality.json صالح');
    }
  } catch (e) {
    errors.push(`تعذر قراءة ملف الشخصية personality.json: ${e.message}`);
  }

  // --- قاعدة البيانات: مجلد قابل للكتابة وترويسة سليمة عند وجود الملف ---
  if (!databaseDirectoryWritable(config.databasePath)) {
    errors.push(`مجلد قاعدة البيانات غير قابل للكتابة: ${path.dirname(config.databasePath)}`);
  }
  if (fs.existsSync(config.databasePath)) {
    try {
      if (databaseFileLooksValid(config.databasePath)) {
        info.push('ملف قاعدة البيانات موجود وترويسته سليمة');
      } else {
        errors.push('ملف قاعدة البيانات موجود لكن ترويسته غير سليمة (ليس SQLite صالحاً) — لا تستبدله قبل أخذ نسخة احتياطية');
      }
    } catch (e) {
      errors.push(`تعذر فحص ملف قاعدة البيانات: ${e.message}`);
    }
  } else {
    info.push('لا توجد قاعدة بيانات بعد — ستُنشأ عند أول تشغيل');
  }

  // --- جلسة Telegram: وجودها فقط ---
  const sessionFile = path.join(config.dataDir, 'session.txt');
  if (config.telegramSession) {
    info.push('جلسة Telegram مضبوطة عبر TELEGRAM_SESSION');
  } else if (fs.existsSync(sessionFile)) {
    info.push('جلسة Telegram موجودة في data/session.txt');
  } else {
    warnings.push('لا توجد جلسة Telegram بعد — أول تشغيل سيطلب تسجيل الدخول من Console');
  }

  // --- ملخصات عددية آمنة ---
  info.push(`عدد معرفات المشرفين في ADMIN_IDS: ${config.adminIds.length}`);
  info.push(`عدد مفاتيح Gemini من البيئة: ${config.geminiApiKeys.length} (قد توجد مفاتيح إضافية مشفرة في قاعدة البيانات)`);

  return {
    ok: errors.length === 0,
    errors,
    warnings: [...new Set(warnings)],
    info,
    nodeVersion: process.version,
  };
}

function main(argv = process.argv.slice(2)) {
  const strict = argv.includes('--strict');
  const result = runChecks();
  console.log('PROJECT L — فحص جاهزية النشر (preflight)');
  console.log(`Node: ${result.nodeVersion}`);
  for (const line of result.info) console.log(`  [ok] ${line}`);
  for (const warning of result.warnings) console.log(`  [تحذير] ${warning}`);
  for (const error of result.errors) console.log(`  [خطأ] ${error}`);
  if (result.errors.length) {
    console.log(`النتيجة: غير جاهز — ${result.errors.length} خطأ حرج`);
    process.exit(1);
  }
  if (strict && result.warnings.length) {
    console.log(`النتيجة: فشل الوضع الصارم — ${result.warnings.length} تحذير`);
    process.exit(2);
  }
  console.log(result.warnings.length
    ? `النتيجة: جاهز للتشغيل مع ${result.warnings.length} تحذير (راجعها قبل الإنتاج)`
    : 'النتيجة: جاهز للتشغيل ✅');
  process.exit(0);
}

if (require.main === module) main();

module.exports = {
  runChecks,
  parseNodeVersion,
  compareVersions,
  MIN_NODE,
  TARGET_NODE,
};
