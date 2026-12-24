'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-l-video-'));
process.env.DATABASE_PATH = path.join(tempDir, 'test.db');
process.env.LOG_TO_FILE = 'false';
process.env.GEMINI_API_KEYS = 'test-key';
process.env.TOOL_IMAGE_ENABLED = 'false';
process.env.TOOL_VIDEO_ENABLED = 'false';
process.env.TOOL_VIDEO_MAX_BYTES = '1024';
process.env.REQUIRE_APPROVAL = 'true';

const db = require('../src/db');
const tools = require('../src/tools');
const gemini = require('../src/gemini');
const videoTool = require('../src/tools/video');
const conversation = require('../src/conversation');

function jsonResponse(data, status = 200, contentType = 'application/json') {
  return {
    status,
    headers: { get: () => contentType },
    json: async () => data,
  };
}

function videoAnalysis() {
  return JSON.stringify({
    mainTopic: 'موضوع تجريبي',
    visualSummary: 'مشهد تجريبي',
    audioSummary: null,
    transcript: null,
    mainIdea: 'فكرة تجريبية',
    importantEvents: ['حدث تجريبي'],
    confidence: 0.8,
    limitations: [],
  });
}

test('Phase 2 video links and uploaded video workflow', async (t) => {
  tools.initPhase2Tools();

  await t.test('registers video as implemented but disabled by default', () => {
    const tool = tools.getTool('video');
    assert.equal(tool.implemented, true);
    assert.equal(tool.enabled, false);
    assert.deepEqual(tool.capabilities, ['link_metadata', 'video_understanding']);
    assert.equal(tools.getTool('audio').implemented, true);
    assert.equal(tools.getTool('audio').enabled, false);
  });

  await t.test('detects supported platforms and applies Instagram/TikTok priority', () => {
    assert.equal(videoTool.detectPlatform('https://www.instagram.com/reel/abc123/'), 'instagram');
    assert.equal(videoTool.detectPlatform('https://www.tiktok.com/@user/video/123456789'), 'tiktok');
    assert.equal(videoTool.detectPlatform('https://youtu.be/abc123'), 'youtube');
    assert.equal(
      videoTool.findLink('youtube https://youtu.be/abc123 then https://www.instagram.com/reel/abc123/'),
      'https://www.instagram.com/reel/abc123/'
    );
    assert.equal(
      videoTool.findLink('رابط https://www.tiktok.com/@user/video/123456،'),
      'https://www.tiktok.com/@user/video/123456'
    );
    assert.equal(
      videoTool.findLink('https://www.tiktok.com/@user/video/123456 then https://www.instagram.com/reel/abc123/'),
      'https://www.tiktok.com/@user/video/123456'
    );
    assert.throws(
      () => videoTool.validateInput({ url: 'https://example.com/video/123' }),
      (error) => error.code === 'UNSUPPORTED_PLATFORM'
    );
    assert.throws(
      () => videoTool.validateInput({ url: 'http://www.youtube.com/watch?v=abc123' }),
      (error) => error.code === 'INVALID_URL'
    );
  });

  await t.test('retrieves only whitelisted public link metadata through the engine', async () => {
    tools.setToolEnabled('video', true, { roles: ['admin'], adminId: 42 });
    const originalFetch = globalThis.fetch;
    let requestedUrl = '';
    globalThis.fetch = async (url) => {
      requestedUrl = String(url);
      return jsonResponse({ title: 'فيديو تجريبي', author_name: 'قناة', provider_name: 'Instagram' });
    };
    try {
      const result = await tools.executeTool('video', {
        url: 'https://www.instagram.com/reel/abc123/',
      }, { roles: ['user'], telegramId: 100 });
      assert.equal(result.ok, true);
      assert.equal(result.result.mode, 'metadata');
      assert.equal(result.result.metadata.title, 'فيديو تجريبي');
      assert.equal(result.result.mainTopic, null);
      assert.match(requestedUrl, /instagram\.com\/api\/oembed/);
      assert.match(videoTool.formatVideoResult(result.result), /بيانات تعريفية فقط/);
      assert.ok(db.getToolUsage('video').some((row) => row.status === 'success'));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await t.test('blocked public link returns an honest tool error', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => jsonResponse({ error: 'blocked' }, 403);
    try {
      const result = await tools.executeTool('video', {
        url: 'https://www.tiktok.com/@user/video/123456',
      }, { roles: ['user'] });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'VIDEO_ACCESS_FAILED');
      assert.match(result.error, /لا يمكنني|يمكن طلب/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  await t.test('link messages do not fall through to a fabricated text analysis', async () => {
    db.upsertUser({ telegramId: 900, displayName: 'Link User' });
    db.setUserStatus(900, 'APPROVED');
    const originalFetch = globalThis.fetch;
    const originalGenerate = gemini.generate;
    let generateCalled = false;
    globalThis.fetch = async () => jsonResponse({ title: 'عنوان الرابط', author_name: 'قناة' });
    gemini.generate = async () => {
      generateCalled = true;
      return 'تحليل مختلق';
    };
    try {
      const result = await conversation.handleIncoming({
        telegramId: 900,
        displayName: 'Link User',
        text: 'رابط https://www.youtube.com/watch?v=abc123',
        messageType: 'text',
      });
      assert.equal(result.action, 'reply');
      assert.equal(generateCalled, false);
      assert.match(result.reply, /عنوان الرابط/);
      assert.match(result.reply, /لم يتم تحليل مشاهد/);
    } finally {
      globalThis.fetch = originalFetch;
      gemini.generate = originalGenerate;
    }
  });

  await t.test('uploaded video bytes reach Gemini and produce structured analysis', async () => {
    const originalGenerateVideo = gemini.generateVideo;
    let capturedRequest;
    gemini.generateVideo = async (systemPrompt, request) => {
      capturedRequest = request;
      return videoAnalysis();
    };
    try {
      const result = await videoTool.run({
        video: { data: Buffer.from('video'), mimeType: 'video/mp4', size: 5 },
      }, {});
      assert.equal(result.mode, 'analysis');
      assert.equal(result.platform, 'telegram');
      assert.equal(result.mainTopic, 'موضوع تجريبي');
      assert.equal(Buffer.from(capturedRequest.video.data).toString(), 'video');
      assert.equal(capturedRequest.video.mimeType, 'video/mp4');
      assert.equal(videoTool.validateResult(result), true);
      assert.match(videoTool.formatVideoResult(result), /موضوع تجريبي/);
    } finally {
      gemini.generateVideo = originalGenerateVideo;
    }
  });

  await t.test('declared oversized video is rejected before download', async () => {
    let downloads = 0;
    await assert.rejects(
      videoTool.run({
        video: {
          mimeType: 'video/mp4',
          size: 2048,
          download: async () => {
            downloads++;
            return Buffer.from([1]);
          },
        },
      }, {}),
      (error) => error.code === 'FILE_TOO_LARGE'
    );
    assert.equal(downloads, 0);
  });

  await t.test('pending video messages do not download media before approval', async () => {
    let downloads = 0;
    const media = {
      mimeType: 'video/mp4',
      size: 3,
      download: async () => {
        downloads++;
        return Buffer.from([1, 2, 3]);
      },
    };
    const pending = await conversation.handleIncoming({
      telegramId: 901,
      displayName: 'Video User',
      text: '',
      messageType: 'video',
      media,
    });
    assert.equal(pending.action, 'pending');
    assert.equal(downloads, 0);

    db.setUserStatus(901, 'APPROVED');
    const originalGenerateVideo = gemini.generateVideo;
    gemini.generateVideo = async () => videoAnalysis();
    try {
      const approved = await conversation.handleIncoming({
        telegramId: 901,
        displayName: 'Video User',
        text: '',
        messageType: 'video',
        media,
      });
      assert.equal(approved.action, 'reply');
      assert.equal(downloads, 1);
      assert.match(approved.reply, /موضوع تجريبي/);
    } finally {
      gemini.generateVideo = originalGenerateVideo;
    }
  });

  await t.test('invalid model output is isolated as a video tool error', async () => {
    const originalGenerateVideo = gemini.generateVideo;
    gemini.generateVideo = async () => 'not-json';
    try {
      const result = await tools.executeTool('video', {
        video: { data: Buffer.from('abc'), mimeType: 'video/mp4', size: 3 },
      }, { roles: ['user'] });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'INVALID_MODEL_RESULT');
    } finally {
      gemini.generateVideo = originalGenerateVideo;
    }
  });
});

test.after(() => {
  try { db.closeDb(); } catch (e) { /* ignore */ }
  fs.rmSync(tempDir, { recursive: true, force: true });
});
