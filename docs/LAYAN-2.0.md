# LAYAN 2.0 — دليل البنية والإعدادات

هذا المستند يشرح الأجزاء الجديدة التي أضيفت فوق مشروع LianAi existant (PROJECT L) دون استبدال التقنيات الموجودة (Node.js + GramJS + Telegraf + Gemini + SQLite).

## البنية الجديدة

```
LianAi/
├── config/                     # الإعدادات Canonical (بلا أسرار)
│   ├── app.json
│   ├── personality.json        # الشخصية V2 الهادئة باللهجة البصرية
│   ├── identity-response.json  # الهوية الرقمية Canonical
│   ├── relationships.json      # 8 مستويات LRS + العتبات
│   ├── response-behavior.json  # التأخير والكتابة
│   ├── memory.json
│   ├── character-memory.json
│   ├── character-lore.json     # lore معتمدة (خيالية)
│   ├── media.json
│   ├── social-platforms.json
│   ├── model.json
│   └── features.json             # Feature flags
├── security/
│   ├── policy.json
│   ├── identity-policy.json
│   └── permissions.json
├── src/
│   ├── configLoader.js         # تحميل/التحقق من JSON
│   ├── diagnostics.js          # requestId + مراحل + قاموس الأخطاء
│   ├── identity/identityController.js
│   ├── relationships/lrsEngine.js      # 8 مستويات، progress ≤ +1
│   ├── characterMemory/loreManager.js # CLM: اقتراح → موافقة المالك
│   ├── core/promptBuilder.js           # 10 طبقات منفصلة
│   ├── core/messageRouter.js           # TEXT/PHOTO/VIDEO/URL/...
│   ├── timing/responseTiming.js        # mínimo/máximo delay
│   ├── timing/chatQueue.js              # طابور لكل محادثة
│   ├── timing/typingManager.js         # sendChatAction / SetTyping
│   ├── links/urlGuard.js               # حماية SSRF
│   ├── links/linkAnalyzer.js           # SMAE: نتيجة موحدة بحالات honest
│   └── security/securityCore.js       # LSSC: rate limit, validation, صلاحيات
└── test/layan2.test.js
```

## خط الأنابيب النهائي

```
Telegram Update → Dedup → Input Security → Rate Limit → Message Router
→ Typing → Identity Intent → LRS Context → User Memory → Character Lore
→ Prompt Builder (10 layers) → Text/Image/Video/Link → Gemini
→ Output Validation → Response Timing → إرسال → تحديث الذاكرة → تنظيف → Diagnostics
```

## ما الذي يتغير أين (دليل الإعداد)

| الجانب | الملف |
|---|---|
| الشخصية والأسلوب | `config/personality.json` + `personality_data/personality.json` |
| الهوية | `config/identity-response.json` |
| مراحل العلاقة | `config/relationships.json` |
| التأخير والكتابة | `config/response-behavior.json` |
| الذاكرة | `config/memory.json` |
| Lore الشخصية | `config/character-lore.json` + `data/character-lore-store.json` |
| الصور/الفيديو | `config/media.json` + TOOL_*_MAX_BYTES |
| المنصات | `config/social-platforms.json` |
| النموذج | `config/model.json` + GEMINI_MODEL |
| تفعيل الميزات | `config/features.json` أو FEATURE_* في .env |
| الأمان | `security/*.json` |

## استضافة (Hosting)

- نقطة التشغيل: `node index.js` أو `npm start` — بلا أي إدخال تفاعلي إجباري.
- كل الأسرار من `.env` فقط؛ لا شيء سري في JSON أو الكود أو Git.
- أي feature flag معطّل لا يكسر المحادثة النصية.
- shutdown نظيف يوقف المجدول والمهام ونوافذ الكتابة.
