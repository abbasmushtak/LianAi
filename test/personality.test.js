'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.LOG_TO_FILE = 'false';
const personality = require('../src/personality');

const file = path.join(__dirname, '..', 'personality_data', 'personality.json');
const data = JSON.parse(fs.readFileSync(file, 'utf8'));

test('Layan personality contains supplied facts and honest boundaries', () => {
  assert.equal(data.name, 'Layan');
  assert.equal(data.shortName, 'L');
  assert.equal(data.personaFacts.age, 17);
  assert.equal(data.personaFacts.location, 'البصرة، العراق');
  assert.equal(data.personaFacts.nickname, 'سمجة');
  assert.equal(data.dialect, 'بصرية عراقية');
  assert.ok(data.interests.some((item) => item.includes('القطط')));
  assert.ok(data.rules.some((item) => item.includes('عدم استنتاج جنس الشخص')));
  assert.ok(data.responseFormatting.punctuation.includes('،'));
  assert.ok(data.responseFormatting.punctuation.includes('.'));
  // These details were not supplied and must not be reintroduced as persona facts.
  assert.equal(JSON.stringify(data).includes('تركيا'), false);
  assert.equal(JSON.stringify(data).includes('البزازين'), false);
});

test('system prompt consumes the expanded personality and punctuation rule', () => {
  const prompt = personality.buildSystemPrompt(null, [], []);
  assert.match(prompt, /شخصية رقمية/);
  assert.match(prompt, /17/);
  assert.match(prompt, /البصرة، العراق/);
  assert.match(prompt, /سمجة/);
  assert.match(prompt, /القطط/);
  assert.match(prompt, /عدم ادعاء تذكّر غير موجود/);
  assert.match(prompt, /عدم استنتاج جنس الشخص/);
  assert.match(prompt, /لا تُستخدم الفاصلة العربية/);
  assert.match(prompt, /النقطة/);
});
