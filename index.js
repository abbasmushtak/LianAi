'use strict';
/**
 * PROJECT L — نقطة التشغيل الرئيسية (index.js)
 * التشغيل على SlimeHost / Pterodactyl:  node index.js
 * أو عبر أمر التشغيل في اللوحة:        npm start
 *
 * الترتيب: إعدادات → سجلات → قاعدة بيانات → شخصية → أدوات → بوت إدارة → حساب ليان → مجدول
 */
const fs = require('fs');
const { config, validate } = require('./src/config');
const logger = require('./src/logger');
const db = require('./src/db');
const personality = require('./src/personality');
const gemini = require('./src/gemini');
const tools = require('./src/tools');
const adminBot = require('./src/adminBot');
const layan = require('./src/layan');
const scheduler = require('./src/scheduler');

async function main() {
  console.log('========================================');
  console.log('  PROJECT L — Layan (Phase 1 Core + Phase 2 tools)');
  console.log('========================================');

  // مجلدات البيانات والسجلات
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.logsDir, { recursive: true });

  const warnings = validate();
  if (warnings.length) {
    console.log('\n⚠️  تحذيرات إعداد:');
    warnings.forEach((w) => console.log(`   - ${w}`));
    console.log('   (النظام سيعمل بوضع جزئي — راجع ملف .env)\n');
  }

  // LAYAN 2.0: validate canonical JSON configuration (config/, security/).
  const configProblems = require('./src/configLoader').startupReport();
  if (configProblems.length) {
    console.log('\n⚠️  تحذيرات إعداد JSON:');
    configProblems.forEach((w) => console.log(`   - ${w}`));
  }

  db.initDb();
  gemini.loadSettings();
  db.applyRetention();
  personality.loadPersonality();
  tools.initPhase2Tools();
  // LAYAN 3.0: dynamic owner settings (admin panel overrides) apply to the
  // running process right after startup defaults.
  require('./src/settings').applyRuntime();

  // بوت الإدارة أولاً (يعمل حتى بدون حساب ليان)
  adminBot.startAdminBot();

  // حساب ليان (User Account)
  await layan.startLayan();

  // المجدول
  scheduler.startScheduler();

  logger.info('app', 'PROJECT L يعمل الآن ✅');
  console.log('\n✅ PROJECT L يعمل. راقب Console هنا والسجلات في logs/\n');

  // إيقاف نظيف: إغلاق المجدول والبوت وحساب Telegram وقاعدة البيانات.
  let shuttingDown = false;
  const shutdown = async (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('app', `إشارة ${signal} — إيقاف نظيف...`);
    scheduler.stopScheduler();
    adminBot.stopAdminBot();
    await layan.stopLayan();
    db.closeDb();
    logger.close();
    process.exit(exitCode);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // تسجيل الأخطاء غير المتوقعة دون إخفائها أو تركها بلا سجل.
  process.on('unhandledRejection', (err) => {
    logger.error('app', `UnhandledRejection: ${err && err.message ? err.message : err}`);
  });
  process.on('uncaughtException', (err) => {
    logger.error('app', `UncaughtException: ${err && err.message ? err.message : err}`);
    shutdown('uncaughtException', 1);
  });
}

main().catch((err) => {
  const message = err && err.message ? err.message : String(err);
  logger.error('app', `فشل تشغيل PROJECT L: ${message}`);
  console.error('❌ فشل تشغيل PROJECT L:', message);
  if (err && err.stack) console.error(err.stack);
  logger.close();
  process.exit(1);
});
