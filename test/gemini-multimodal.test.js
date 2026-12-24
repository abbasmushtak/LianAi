'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-l-multimodal-'));
process.env.DATABASE_PATH = path.join(tempDir, 'test.db');
process.env.LOG_TO_FILE = 'false';
process.env.GEMINI_API_KEYS = 'test-key';

let capturedRequest;
let generateContentImpl = async () => ({ text: 'ok' });
class MockGoogleGenAI {
  constructor({ apiKey }) { this.apiKey = apiKey; }
  get models() {
    return {
      generateContent: async (params) => {
        capturedRequest = params;
        return generateContentImpl(params);
      },
    };
  }
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@google/genai') return { GoogleGenAI: MockGoogleGenAI };
  return originalLoad.call(this, request, parent, isMain);
};

const db = require('../src/db');
const { config } = require('../src/config');
const gemini = require('../src/gemini');

test('Gemini multimodal request contains inline image and abort signal', async () => {
  const controller = new AbortController();
  const result = await gemini.generateMultimodal('system', {
    text: 'describe',
    image: { data: Buffer.from('abc'), mimeType: 'image/png' },
    signal: controller.signal,
  });
  assert.equal(result, 'ok');
  const parts = capturedRequest.contents[capturedRequest.contents.length - 1].parts;
  const inline = parts.find((part) => part.inlineData);
  assert.ok(inline);
  assert.equal(Buffer.from(inline.inlineData.data, 'base64').toString(), 'abc');
  assert.equal(inline.inlineData.mimeType, 'image/png');
  assert.equal(capturedRequest.config.abortSignal, controller.signal);
  assert.equal(capturedRequest.apiKey, undefined);
});

test('Gemini video request contains inline video and abort signal', async () => {
  const controller = new AbortController();
  const result = await gemini.generateVideo('system', {
    text: 'describe video',
    video: { data: Buffer.from('video'), mimeType: 'video/mp4' },
    signal: controller.signal,
  });
  assert.equal(result, 'ok');
  const parts = capturedRequest.contents[capturedRequest.contents.length - 1].parts;
  const inline = parts.find((part) => part.inlineData);
  assert.ok(inline);
  assert.equal(Buffer.from(inline.inlineData.data, 'base64').toString(), 'video');
  assert.equal(inline.inlineData.mimeType, 'video/mp4');
  assert.equal(capturedRequest.config.abortSignal, controller.signal);
});

test('aborted provider request does not retry another key', async () => {
  const previousKeys = config.geminiApiKeys;
  const previousImpl = generateContentImpl;
  const controller = new AbortController();
  let calls = 0;
  config.geminiApiKeys = ['key-one', 'key-two'];
  generateContentImpl = async () => {
    calls++;
    controller.abort();
    const error = new Error('aborted');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    throw error;
  };
  try {
    await assert.rejects(
      gemini.generateVideo('system', {
        video: { data: Buffer.from('video'), mimeType: 'video/mp4' },
        signal: controller.signal,
      }),
      (error) => error.code === 'ABORT_ERR'
    );
    assert.equal(calls, 1);
  } finally {
    config.geminiApiKeys = previousKeys;
    generateContentImpl = previousImpl;
  }
});

test.after(() => {
  Module._load = originalLoad;
  try { db.closeDb(); } catch (e) { /* ignore */ }
  fs.rmSync(tempDir, { recursive: true, force: true });
});
