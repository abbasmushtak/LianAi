# PROJECT L — مخطط البيانات (ERD نصي، PROMPT 03)

القاعدة: SQLite (`data/project-l.db`)، ترحيلات إضافية في `src/db.js`
(`migrate` + `ensureCoreColumns` يضيف أي عمود ناقص من المخطط الحالي
للقواعد القديمة دون حذف بيانات). النوع المرجعي للعلاقات:
`users.id` هو المفتاح الأب لمعظم الجداول.

## الجداول والعلاقات

| الجدول | المفتاح/العلاقات | الغرض |
|---|---|---|
| `users` | `id` PK، `telegram_id` UNIQUE | ملف كل مستخدم: حالة موافقة، تفضيلات تواصل، ألفة/علاقة افتراضية، ساعات هدوء (افتراضياً 00:00–00:00)، آخر موضوع/تحليل |
| `conversations` | `id` PK، `user_id` → `users.id` | محادثة لكل مستخدم/سياق |
| `messages` | `id` PK، `user_id` → `users.id`، `conversation_id` اختياري | سجل رسائل بحالة معالجة ونوع وأداة ونتيجة مختصرة؛ نصوص مشفرة اختيارياً |
| `memory_items` | `id` PK، `user_id` → `users.id`، `import_batch_id` اختياري | ذاكرة بطبقة (semantic/relationship/episodic/long_term) وفئة وثقة وحالات موافقة/مراجعة ومصدر |
| `memory_sources` | `memory_id` → `memory_items.id` | مصادر معلومة الذاكرة |
| `memory_reviews` | `memory_id` → `memory_items.id` | سجل مراجعات الاقتراحات |
| `relationship_categories` | `key` PK | تصنيفات العلاقات الثمانية (مفاتيح إنجليزية + `name_ar` معتمد)، حدود ألفة وأسلوب |
| `user_relationships` | `user_id` PK → `users.id` | سياق تعامل: تصنيف، ألفة، أسلوب، مواضيع مشتركة، حدود، ملاحظات مشرف |
| `conversation_topics` | `id` PK، `user_id` → `users.id` | مواضيع مفتوحة/مغلقة لكل مستخدم |
| `interaction_events` | `id` PK، `user_id` → `users.id` | أحداث تفاعل (منها مبادرات `proactive`) تُبنى عليها إعادة تقييم العلاقة |
| `initiative_preferences` | `user_id` PK → `users.id` | تفضيلات مبادرة لكل مستخدم (موافقة، حد يومي، هدوء، أيام، مواضيع، مستوى) |
| `scheduled_tasks` | `id` PK، `user_id` → `users.id` | مهام مجدولة بحمولة وحالة وموعد |
| `api_providers` | `id` PK، `name` UNIQUE | سجل مزودين (التشغيل الفعلي في `providerRouter`) |
| `api_key_metadata` | `id` PK، `key_hash` UNIQUE | مفاتيح مشفرة (بـ `DATA_ENCRYPTION_KEY`) وبيانات وصفية — لا نص صريح |
| `api_usage` | `id` PK، `user_id` اختياري | كل طلب مزود: مزود/نموذج/مفتاح مجزأ/نجاح/خطأ + `prompt_tokens/completion_tokens/total_tokens` |
| `tool_registry` | `name` PK | حالة أدوات محفوظة (تُزامن مع إعدادات `tool.enabled.*`) |
| `tool_executions` | `id` PK | سجل تنفيذ أدوات ببيانات وصفية فقط |
| `tool_usage` | `id` PK | عدّادات/ملخص استخدام أدوات دون محتوى خام |
| `admin_users` | `id` PK، `telegram_id` UNIQUE | مشرفو قاعدة إضافيون (مع `ADMIN_IDS` البيئي) |
| `admin_audit` | `id` PK | تدقيق إداري: فعل، تفاصيل، `previous_value/new_value` منظمة، نجاح |
| `settings` | `key` PK | إعدادات runtime (نموذج، حدود، حالات أدوات، إيقاف استقبال) |
| `prompt_versions` | `id` PK، UNIQUE(name,version) | نسخ شخصية/برومبتات نشطة وسابقة |
| `media_metadata` | `id` PK، `user_id` → `users.id`، UNIQUE(message_id,media_type) | بيانات وصفية للوسائط وانتهاء احتفاظها |
| `import_batches` | `id` PK، `batch_id` UNIQUE | دفعات استيراد محادثات وملخصاتها وحالة اعتمادها |

## سياسات

- **الاحتفاظ:** رسائل 180 يوماً، وسائط وصفية 30 يوماً (D-05/D-15 معتمدة).
- **الترحيل:** `schema_migrations` يسجل النسخة 1، و`ensureCoreColumns`
  إضافي بحت — تضيف الأعمدة الناقصة بقيم افتراضية آمنة ولا تحذف صفوفاً.
  التوكنز أُضيفت حديثاً بنفس الآلية (`prompt/completion/total_tokens DEFAULT 0`).
- **التشفير الاختياري:** حقول رسائل/ذاكرة مشفرة عند ضبط `DATA_ENCRYPTION_KEY`؛
  مفاتيح API المخزنة بقاعدة البيانات تتطلب المفتاح أصلاً.
- **الفهارس:** رسائل/ذاكرة/مواضيع/أحداث/استخدام أدوات مفهرسة بالمستخدم والزمن.
