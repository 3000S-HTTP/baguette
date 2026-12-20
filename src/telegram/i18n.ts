/** Bilingual (English / Persian) UI strings. `t(lang, key, params)` replaces {name} placeholders. */

export type Lang = 'en' | 'fa';

type Pair = { en: string; fa: string };

export const STRINGS: Record<string, Pair> = {
  /* ---------------------------------------------------------------- engine */
  'eng.working': { en: '⏳ Working on it…', fa: '⏳ در حال انجام کار…' },
  'eng.waiting_approval': { en: '⏸ Waiting for your approval…', fa: '⏸ در انتظار تأیید شما…' },
  'eng.cancelled': { en: '⏹ Task cancelled by the owner.', fa: '⏹ کار به درخواست مالک لغو شد.' },
  'eng.max_steps': {
    en: '⚠️ I reached the step limit ({steps} steps) before finishing. Partial work is saved — send a follow-up message to continue.',
    fa: '⚠️ پیش از رسیدن به پایان کار به سقف مراحل ({steps} مرحله) رسیدم. کارهای انجام‌شده ذخیره شده‌اند؛ برای ادامه یک پیام دیگر بفرستید.',
  },
  'eng.failed': { en: '⚠️ I could not complete this task: {reason}', fa: '⚠️ نتوانستم این کار را کامل کنم: {reason}' },
  'eng.no_provider': {
    en: 'No AI provider is configured yet. Add one with /provider add (Base URL, API key, model).',
    fa: 'هنوز هیچ سرویس‌دهندهٔ هوش مصنوعی تنظیم نشده است. با ‎/provider add‎ یکی اضافه کنید (نشانی Base URL، کلید API و مدل).',
  },
  'eng.no_model': {
    en: 'No model is selected for this chat or agent. Pick one with /model, or set a default model on the provider with /provider.',
    fa: 'برای این گفت‌وگو یا ایجنت مدلی انتخاب نشده است. با ‎/model‎ یک مدل انتخاب کنید یا برای سرویس‌دهنده مدل پیش‌فرض تعیین کنید (‎/provider).',
  },
  'eng.provider_missing': {
    en: 'The selected AI provider is missing or disabled. Check /provider and pick another one with /model.',
    fa: 'سرویس‌دهندهٔ انتخاب‌شده حذف شده یا غیرفعال است. وضعیت را با ‎/provider‎ ببینید و با ‎/model‎ سرویس‌دهندهٔ دیگری انتخاب کنید.',
  },
  'eng.key_decrypt': {
    en: 'The saved credentials for provider "{name}" could not be decrypted (did MASTER_ENCRYPTION_KEY change?). Re-enter them with /apikey.',
    fa: 'اطلاعات محرمانهٔ سرویس‌دهندهٔ «{name}» قابل رمزگشایی نبود (شاید MASTER_ENCRYPTION_KEY عوض شده باشد). آن را با ‎/apikey‎ دوباره وارد کنید.',
  },
  'eng.retrying': {
    en: '⏳ The AI provider had a temporary problem. I will retry automatically in a moment…',
    fa: '⏳ سرویس‌دهندهٔ هوش مصنوعی موقتاً دچار مشکل شد. لحظه‌ای دیگر به‌طور خودکار دوباره تلاش می‌کنم…',
  },
  'eng.retry_exhausted': { en: 'The AI provider kept failing. Last error: {reason}', fa: 'سرویس‌دهندهٔ هوش مصنوعی چند بار پشت سر هم خطا داد. آخرین خطا: {reason}' },
  'eng.empty_reply': {
    en: '⚠️ The model returned an empty reply. Try again, or check the model name with /model.',
    fa: '⚠️ مدل پاسخ خالی برگرداند. دوباره تلاش کنید یا نام مدل را با ‎/model‎ بررسی کنید.',
  },
  'eng.length_note': { en: '\n\n_(Reply cut off: the output token limit was reached.)_', fa: '\n\n_(پاسخ ناتمام ماند: به سقف توکن خروجی رسید.)_' },
  'eng.approval_title': { en: '🔐 Approval needed', fa: '🔐 نیاز به تأیید' },
  'eng.approval_hint': {
    en: 'The agent wants to perform a sensitive action. Approve or deny it:',
    fa: 'ایجنت می‌خواهد کاری حساس انجام دهد. آن را تأیید یا رد کنید:',
  },
  'eng.approval_tool': { en: 'Action', fa: 'عملیات' },
  'eng.approval_preview': { en: 'Details', fa: 'جزئیات' },
  'eng.approve': { en: '✅ Approve', fa: '✅ تأیید' },
  'eng.deny': { en: '❌ Deny', fa: '❌ رد کردن' },
  'eng.approved_note': { en: '✅ Approved by owner.', fa: '✅ به تأیید مالک رسید.' },
  'eng.denied_note': { en: '❌ Denied by owner.', fa: '❌ مالک آن را رد کرد.' },
  'eng.denied_result': {
    en: 'Action denied by the owner. Do not retry this action unless the owner explicitly asks for it.',
    fa: 'مالک این عملیات را رد کرد. تا زمانی که مالک صریحاً نخواهد، این کار را دوباره انجام نده.',
  },
  'eng.step_stopped': { en: 'Stopped: the step limit was reached before this action ran.', fa: 'متوقف شد: پیش از اجرای این عملیات به سقف مراحل رسیدیم.' },
  'eng.busy': {
    en: '⏳ I am still working on the previous task in this chat. Wait for it to finish, or use /cancel to stop it.',
    fa: '⏳ هنوز مشغول انجام کار قبلی در این گفت‌وگو هستم. صبر کنید تا تمام شود یا با ‎/cancel‎ متوقفش کنید.',
  },
  'eng.cancel_note': { en: 'Cancelled by the owner before this action ran.', fa: 'پیش از اجرای این عملیات، مالک کار را لغو کرد.' },
  'eng.docs_caption': { en: '📎 {path}', fa: '📎 {path}' },
  'eng.summary_prefix': { en: 'Earlier conversation summary', fa: 'خلاصهٔ گفت‌وگوهای قبلی' },

  /* -------------------------------------------------------------- progress */
  'prog.header': { en: '⏳ Working… ({step}/{max} steps)', fa: '⏳ در حال کار… ({step}/{max} مرحله)' },
  'prog.plan': { en: '📋 Plan', fa: '📋 برنامه' },
  'prog.recent': { en: '🔧 Recent actions', fa: '🔧 کارهای اخیر' },
  'prog.thinking': { en: 'Thinking about the next step…', fa: 'در حال فکر کردن برای گام بعدی…' },
  'prog.start': {
    en: '🚀 Task accepted — agent <b>{agent}</b> · up to {steps} steps.',
    fa: '🚀 کار پذیرفته شد — ایجنت <b>{agent}</b> · حداکثر {steps} مرحله.',
  },
  'prog.start_project': { en: '📁 Project: <b>{project}</b>', fa: '📁 پروژه: <b>{project}</b>' },
  'prog.start_skills': { en: '🧩 Active skills: {skills}', fa: '🧩 مهارت‌های فعال: {skills}' },
  'prog.step': {
    en: '🧠 Step {step}/{max} — asking {provider} · {model} ({messages} messages, {tools} tools available)',
    fa: '🧠 گام {step} از {max} — در حال پرسش از {provider} · {model} ({messages} پیام، {tools} ابزار در دسترس)',
  },
  'prog.says': { en: '💬 {text}', fa: '💬 {text}' },
  'prog.next_tools': { en: '🧠 Next actions: calling {tools}', fa: '🧠 اقدام بعدی: فراخوانی {tools}' },
  'prog.tool_start': { en: '🛠 Running <b>{tool}</b>', fa: '🛠 اجرای <b>{tool}</b>' },
  'prog.tool_input': { en: '📥 Input:', fa: '📥 ورودی:' },
  'prog.tool_done': {
    en: '✅ <b>{tool}</b> finished in {ms} ms{summary}',
    fa: '✅ <b>{tool}</b> در {ms} میلی‌ثانیه تمام شد{summary}',
  },
  'prog.tool_fail': {
    en: '❌ <b>{tool}</b> failed after {ms} ms — {reason}',
    fa: '❌ <b>{tool}</b> پس از {ms} میلی‌ثانیه ناموفق بود — {reason}',
  },
  'prog.tool_skipped': { en: '⚠️ <b>{tool}</b> was not run — {reason}', fa: '⚠️ <b>{tool}</b> اجرا نشد — {reason}' },
  'prog.output': { en: '📤 Output:', fa: '📤 خروجی:' },
  'prog.retry': {
    en: '⏳ {provider} is temporarily unavailable ({reason}). Retrying automatically…',
    fa: '⏳ {provider} موقتاً در دسترس نیست ({reason}). به‌طور خودکار دوباره تلاش می‌کنم…',
  },
  'prog.paused': {
    en: '⏸ Pausing here to stay within the free request budget. I will continue automatically within about a minute — no need to resend your message.',
    fa: '⏸ برای ماندن در سهمیهٔ درخواست رایگان اینجا مکث می‌کنم. حدود یک دقیقهٔ دیگر خودکار ادامه می‌دهم — لازم نیست پیام‌تان را دوباره بفرستید.',
  },
  'prog.resumed': { en: '▶️ Resuming from step {step}/{max}…', fa: '▶️ ادامه از گام {step} از {max}…' },
  'prog.final': { en: '✍️ Step {step} — writing the final answer…', fa: '✍️ گام {step} — نوشتن پاسخ نهایی…' },

  /* ----------------------------------------------------------------- start */
  'start.text': {
    en: '🥖 <b>Welcome to BAGUETTE</b> — your zero-cost AI agent on Cloudflare Workers Free.\n\nI can research the web, work with D1 project files, read and import GitHub repositories, run static JavaScript checks, and remember what matters — with tools, approvals and edits right inside Telegram.\n\n<b>Quick start</b>\n1. Add an AI provider: /provider add\n2. Pick a model: /model\n3. Just send me a message.\n\nCommands: /help · /status · /settings',
    fa: '🥖 <b>به BAGUETTE خوش آمدید</b> — ایجنت هوش مصنوعی رایگان شما روی Cloudflare Workers Free.\n\nمی‌توانم در وب جست‌وجو کنم، با فایل‌های پروژه در D1 کار کنم، مخزن‌های گیت‌هاب را بخوانم و وارد کنم، کد جاوااسکریپت را از نظر ساختاری بررسی کنم و نکات مهم را به خاطر بسپارم — همه با ابزارها، تأییدیه‌ها و ویرایش‌ها در همین تلگرام.\n\n<b>شروع سریع</b>\n۱. افزودن سرویس‌دهندهٔ هوش مصنوعی: ‎/provider add‎\n۲. انتخاب مدل: ‎/model‎\n۳. همین حالا پیامی برایم بفرستید.\n\nفرمان‌ها: ‎/help‎ · ‎/status‎ · ‎/settings‎',
  },
  'help.text': {
    en: '🥖 <b>BAGUETTE — help</b>\n\n<b>Chat</b>\n• Send any text message to start a task.\n• Send documents, photos, video, audio or voice messages too: text/code and Office files (docx/xlsx/pptx) are imported into the active project, images are shown to vision-capable models, and other media up to 1.2 MB is stored and re-sent with /files.\n• /cancel — stop the current task or input prompt\n• /new — start a new chat session\n• /status — show configuration and current task\n\n<b>AI setup</b>\n• /provider — list / add / default / remove providers\n• /model — choose a model for this chat\n• /apikey — set the API key of a provider (message is deleted after saving)\n• /baseurl — change a provider Base URL\n• /agent — switch or customize agent profiles\n\n<b>Skills &amp; tools</b>\n• /skills — browse skills with buttons\n• /skill list | show | enable | disable | use | unuse | install | update | remove · /skill new (wizard) · /skill upload (send SKILL.md) · /skill install https://…/SKILL.md\n• /mcp — add and call MCP servers (Streamable HTTP) for extra tools\n• /tools — tools available to the current agent\n\n<b>Projects, memory &amp; settings</b>\n• /project — project workspaces (files, diffs, GitHub import)\n• /session — session list, rename, delete\n• /memory — long-term memory list, search, forget\n• /files — stored media: list, send id, delete id, info id\n• /settings — language, GitHub token\n\n<i>Environment:</i> Cloudflare Workers Free has no shell, Python or npm. BAGUETTE writes, reviews and statically checks code; it never pretends to execute it.',
    fa: '🥖 <b>BAGUETTE — راهنما</b>\n\n<b>گفت‌وگو</b>\n• برای شروع کار، هر متنی بفرستید.\n• سند، عکس، ویدیو، صدا یا پیام صوتی هم بفرستید: فایل‌های متنی/کد و آفیس (docx/xlsx/pptx) در پروژهٔ فعال وارد می‌شوند، تصاویر به مدل‌های بینایی داده می‌شوند و سایر رسانه‌ها تا ۱٫۲ مگابایت ذخیره و با ‎/files‎ دوباره ارسال می‌شوند.\n• ‎/cancel‎ — توقف کار فعلی یا لغو ورودی در انتظار\n• ‎/new‎ — شروع گفت‌وگوی جدید\n• ‎/status‎ — نمایش تنظیمات و وضعیت کار فعلی\n\n<b>تنظیم هوش مصنوعی</b>\n• ‎/provider‎ — فهرست، افزودن، پیش‌فرض و حذف سرویس‌دهنده‌ها\n• ‎/model‎ — انتخاب مدل برای این گفت‌وگو\n• ‎/apikey‎ — ثبت کلید API سرویس‌دهنده (پیام پس از ذخیره حذف می‌شود)\n• ‎/baseurl‎ — تغییر نشانی Base URL سرویس‌دهنده\n• ‎/agent‎ — تغییر یا شخصی‌سازی ایجنت‌ها\n\n<b>مهارت‌ها و ابزارها</b>\n• ‎/skills‎ — مرور مهارت‌ها با دکمه‌ها\n• ‎/skill list | show | enable | disable | use | unuse | install | update | remove‎ · ‎/skill new‎ (جادوگر) · ‎/skill upload‎ (ارسال SKILL.md) · ‎/skill install https://…/SKILL.md‎\n• ‎/mcp‎ — افزودن و فراخوانی سرورهای MCP (Streamable HTTP) برای ابزارهای بیشتر\n• ‎/tools‎ — ابزارهای در دسترس ایجنت فعلی\n\n<b>پروژه‌ها، حافظه و تنظیمات</b>\n• ‎/project‎ — پروژه‌ها (فایل‌ها، دیف‌ها، ورود از گیت‌هاب)\n• ‎/session‎ — فهرست، تغییر نام و حذف گفت‌وگوها\n• ‎/memory‎ — فهرست حافظهٔ بلندمدت، جست‌وجو و حذف\n• ‎/files‎ — رسانه‌های ذخیره‌شده: فهرست، ارسال، حذف و اطلاعات\n• ‎/settings‎ — زبان و توکن گیت‌هاب\n\n<i>محیط اجرا:</i> در Cloudflare Workers Free شل، پایتون و npm وجود ندارد. BAGUETTE کد را می‌نویسد، بازبینی و از نظر ساختاری بررسی می‌کند؛ هرگز ادعا نمی‌کند آن را اجرا کرده است.',
  },

  /* -------------------------------------------------------------- buttons */
  'btn.new_chat': { en: '➕ New chat', fa: '➕ گفت‌وگوی جدید' },
  'btn.model': { en: '🧠 Model', fa: '🧠 مدل' },
  'btn.agent': { en: '🧠 Agents', fa: '🧠 ایجنت‌ها' },
  'btn.providers': { en: '🔌 Providers', fa: '🔌 سرویس‌دهنده‌ها' },
  'btn.skills': { en: '🧩 Skills', fa: '🧩 مهارت‌ها' },
  'btn.projects': { en: '📁 Projects', fa: '📁 پروژه‌ها' },
  'btn.sessions': { en: '💬 Sessions', fa: '💬 گفت‌وگوها' },
  'btn.memory': { en: '🧠 Memory', fa: '🧠 حافظه' },
  'btn.status': { en: '📊 Status', fa: '📊 وضعیت' },
  'btn.settings': { en: '⚙️ Settings', fa: '⚙️ تنظیمات' },
  'btn.help': { en: '❓ Help', fa: '❓ راهنما' },
  'btn.tools': { en: '🛠 Tools', fa: '🛠 ابزارها' },
  'btn.add_provider': { en: '➕ Add provider', fa: '➕ افزودن سرویس‌دهنده' },
  'btn.close': { en: '✖️ Close', fa: '✖️ بستن' },
  'btn.back': { en: '◀️ Back', fa: '◀️ بازگشت' },
  'btn.next': { en: 'Next ▶️', fa: 'بعدی ▶️' },
  'btn.prev': { en: '◀️ Prev', fa: '◀️ قبلی' },
  'btn.enable': { en: 'Enable', fa: 'فعال‌سازی' },
  'btn.disable': { en: 'Disable', fa: 'غیرفعال‌سازی' },
  'btn.use': { en: 'Use in chat', fa: 'استفاده در گفت‌وگو' },
  'btn.unuse': { en: 'Deactivate', fa: 'غیرفعال در گفت‌وگو' },
  'btn.set_default': { en: '⭐ Set default', fa: '⭐ تعیین پیش‌فرض' },
  'btn.delete': { en: '🗑 Delete', fa: '🗑 حذف' },
  'btn.confirm_delete': { en: '🗑 Yes, delete', fa: '🗑 بله، حذف کن' },
  'btn.skip': { en: '⏭ Skip', fa: '⏭ رد کردن' },
  'btn.cancel': { en: '✖️ Cancel', fa: '✖️ لغو' },
  'btn.lang_en': { en: 'English', fa: 'English' },
  'btn.lang_fa': { en: 'فارسی', fa: 'فارسی' },
  'btn.custom_model': { en: '✍️ Type a model id', fa: '✍️ وارد کردن نام مدل' },
  'btn.fetch_models': { en: '🔄 Fetch models from provider', fa: '🔄 دریافت فهرست مدل‌ها از سرویس‌دهنده' },
  'btn.reset_model': { en: '↩️ Use agent default', fa: '↩️ استفاده از پیش‌فرض ایجنت' },
  'btn.edit': { en: '✏️ Edit', fa: '✏️ ویرایش' },
  'btn.edit_prompt': { en: '📝 Instructions', fa: '📝 دستورها' },
  'btn.edit_tools': { en: '🛠 Tools', fa: '🛠 ابزارها' },
  'btn.edit_model': { en: '🧠 Model', fa: '🧠 مدل' },
  'btn.reset_agent': { en: '♻️ Reset to built-in defaults', fa: '♻️ بازنشانی به پیش‌فرض' },
  'btn.reset_agent_confirm': { en: '♻️ Yes, reset', fa: '♻️ بله، بازنشانی کن' },
  'btn.open': { en: 'Open', fa: 'باز کردن' },
  'btn.new_project': { en: '➕ New project', fa: '➕ پروژهٔ جدید' },
  'btn.set_token': { en: '🔑 Set GitHub token', fa: '🔑 ثبت توکن گیت‌هاب' },
  'btn.remove_token': { en: '🗑 Remove GitHub token', fa: '🗑 حذف توکن گیت‌هاب' },
  'btn.memory_clear': { en: '🗑 Clear all memories', fa: '🗑 پاک کردن همهٔ حافظه‌ها' },
  'btn.confirm_clear': { en: '🗑 Yes, clear everything', fa: '🗑 بله، همه را پاک کن' },
  'btn.refresh': { en: '🔄 Refresh', fa: '🔄 بازخوانی' },
  'btn.test': { en: '🧪 Test', fa: '🧪 آزمایش' },
  'btn.update': { en: '🔄 Update', fa: '🔄 به‌روزرسانی' },
  'btn.auto_on': { en: '🔔 Auto: ON', fa: '🔔 خودکار: روشن' },
  'btn.auto_off': { en: '🔕 Auto: OFF', fa: '🔕 خودکار: خاموش' },

  /* ------------------------------------------------------------- commands */
  'cmd.unknown': {
    en: 'Unknown command. Send /help to see what I can do.',
    fa: 'این فرمان را نمی‌شناسم. برای دیدن امکانات ‎/help‎ را بفرستید.',
  },
  'cmd.error': { en: '⚠️ Something went wrong: {reason}', fa: '⚠️ خطایی پیش آمد: {reason}' },
  'cmd.owner_only': { en: 'This bot is private.', fa: 'این ربات خصوصی است.' },
  'cmd.flow.expired': { en: 'That input request expired. Start again if you still need it.', fa: 'درخواست ورودی قبلی منقضی شد. اگر هنوز لازم است از نو شروع کنید.' },
  'cmd.flow.cancelled': { en: 'Input cancelled.', fa: 'ورودی لغو شد.' },
  'cmd.btn.expired': { en: 'This button is no longer valid.', fa: 'این دکمه دیگر معتبر نیست.' },

  /* cancel */
  'cancel.none': { en: 'Nothing to cancel right now.', fa: 'الان چیزی برای لغو کردن نیست.' },
  'cancel.flow': { en: 'Input prompt cancelled.', fa: 'درخواست ورودی لغو شد.' },
  'cancel.requested': { en: '⏹ Cancellation requested — stopping the task…', fa: '⏹ درخواست لغو ثبت شد — در حال متوقف کردن کار…' },

  /* status */
  'status.title': { en: '📊 <b>BAGUETTE status</b>', fa: '📊 <b>وضعیت BAGUETTE</b>' },
  'status.config': { en: '<b>Configuration</b>', fa: '<b>پیکربندی</b>' },
  'status.agent': { en: 'Agent: <b>{agent}</b> · Language: <b>{lang}</b>', fa: 'ایجنت: <b>{agent}</b> · زبان: <b>{lang}</b>' },
  'status.providers': { en: 'Providers: <b>{count}</b> (default: {default})', fa: 'سرویس‌دهنده‌ها: <b>{count}</b> (پیش‌فرض: {default})' },
  'status.model': { en: 'Model: <code>{model}</code> via {provider}', fa: 'مدل: <code>{model}</code> از {provider}' },
  'status.model_none': { en: 'Model: not selected yet — use /model', fa: 'مدل: هنوز انتخاب نشده — از ‎/model‎ استفاده کنید' },
  'status.session': { en: 'Session: {title} (<code>{id}</code>, {count} messages)', fa: 'گفت‌وگو: {title} (<code>{id}</code>، {count} پیام)' },
  'status.project': { en: 'Project: {project} — use /project', fa: 'پروژه: {project} — از ‎/project‎ استفاده کنید' },
  'status.run': { en: 'Active task: <b>{status}</b> · step {step}/{max}', fa: 'کار فعال: <b>{status}</b> · مرحلهٔ {step} از {max}' },
  'status.run_none': { en: 'Active task: none', fa: 'کار فعال: هیچ' },
  'status.skills': { en: 'Skills: {enabled} enabled of {total} · active in chat: {active}', fa: 'مهارت‌ها: {enabled} فعال از {total} · فعال در گفت‌وگو: {active}' },
  'status.github': { en: 'GitHub: {state}', fa: 'گیت‌هاب: {state}' },
  'status.github_set': { en: 'token saved 🔑', fa: 'توکن ذخیره شده 🔑' },
  'status.github_unset': { en: 'no token (public reads only)', fa: 'بدون توکن (فقط خواندن عمومی)' },
  'status.memory': { en: 'Long-term memories: {count}', fa: 'حافظه‌های بلندمدت: {count}' },
  'status.secrets': { en: 'Secrets &amp; bindings: {list}', fa: 'محرمانه‌ها و اتصال‌ها: {list}' },
  'status.ok': { en: 'present', fa: 'موجود' },
  'status.missing': { en: 'MISSING', fa: 'ناموجود' },
  'status.usage': { en: 'Request usage: {used} subrequests · {queries} DB queries in this update', fa: 'مصرف این درخواست: {used} زیردرخواست · {queries} پرس‌وجوی پایگاه‌داده' },

  /* providers */
  'prov.title': { en: '🔌 <b>AI providers</b>', fa: '🔌 <b>سرویس‌دهنده‌های هوش مصنوعی</b>' },
  'prov.empty': {
    en: 'No AI provider yet. Use /provider add to connect an OpenAI-, Anthropic- or Responses-compatible API.',
    fa: 'هنوز سرویس‌دهنده‌ای ندارید. با ‎/provider add‎ یک API سازگار با OpenAI، Anthropic یا Responses متصل کنید.',
  },
  'prov.list_footer': { en: 'Use /provider add · /provider default &lt;id&gt; · /provider remove &lt;id&gt; · /provider test &lt;id&gt;', fa: 'دستورها: ‎/provider add‎ · ‎/provider default <id>‎ · ‎/provider remove <id>‎ · ‎/provider test <id>‎' },
  'prov.not_found': { en: 'Provider "{name}" was not found. Use /provider to see the list.', fa: 'سرویس‌دهندهٔ «{name}» پیدا نشد. فهرست را با ‎/provider‎ ببینید.' },
  'prov.default_set': { en: '⭐ Provider "{name}" is now the default.', fa: '⭐ سرویس‌دهندهٔ «{name}» اکنون پیش‌فرض است.' },
  'prov.deleted': { en: '🗑 Provider "{name}" was removed.', fa: '🗑 سرویس‌دهندهٔ «{name}» حذف شد.' },
  'prov.delete_confirm': { en: 'Remove provider "{name}"? Agents and chats using it will fall back to the default provider.', fa: 'سرویس‌دهندهٔ «{name}» حذف شود؟ ایجنت‌ها و گفت‌وگوهایی که از آن استفاده می‌کردند به پیش‌فرض برمی‌گردند.' },
  'prov.testing': { en: 'Testing {name}…', fa: 'در حال آزمایش {name}…' },
  'prov.test_ok': { en: '✅ {name} is reachable. Models endpoint returned {count} model(s){sample}.', fa: '✅ {name} در دسترس است. فهرست مدل‌ها {count} مدل برگرداند{sample}.' },
  'prov.test_fail': { en: '❌ {name} test failed: {reason}', fa: '❌ آزمایش {name} ناموفق بود: {reason}' },

  /* provider add flow */
  'flow.name': { en: 'Step 1/8 · Send a short <b>name</b> for this provider (e.g. "OpenRouter" or "My gateway").', fa: 'گام ۱ از ۸ · یک <b>نام کوتاه</b> برای این سرویس‌دهنده بفرستید (مثلاً «OpenRouter» یا «گیت‌وی من»).' },
  'flow.baseurl': { en: 'Step 2/8 · Send the <b>Base URL</b>, e.g. <code>https://api.openai.com/v1</code> or <code>https://api.anthropic.com/v1</code>.\nHTTPS is required; http:// is only allowed for loopback in local dev.', fa: 'گام ۲ از ۸ · <b>نشانی Base URL</b> را بفرستید؛ مثلاً <code>https://api.openai.com/v1</code> یا <code>https://api.anthropic.com/v1</code>.\nاستفاده از HTTPS الزامی است؛ http:// فقط برای loopback در حالت توسعهٔ محلی پذیرفته می‌شود.' },
  'flow.protocol': { en: 'Step 3/8 · Choose the <b>API protocol</b> of this provider:', fa: 'گام ۳ از ۸ · <b>پروتکل API</b> این سرویس‌دهنده را انتخاب کنید:' },
  'flow.apikey_for': {
    en: 'Send the new <b>API key</b> for provider "{name}".\n🔒 Your message will be deleted immediately after saving and stored encrypted. Send /skip (or tap Skip) to remove the saved key.',
    fa: 'کلید API جدید برای سرویس‌دهندهٔ «{name}» را بفرستید.\n🔒 پیام شما بلافاصله پس از ذخیره حذف و به‌صورت رمزنگاری‌شده نگهداری می‌شود. اگر می‌خواهید کلید ذخیره‌شده حذف شود، ‎/skip‎ را بفرستید یا Skip را بزنید.',
  },
  'flow.baseurl_for': {
    en: 'Send the new <b>Base URL</b> for provider "{name}" (e.g. <code>https://api.openai.com/v1</code>).',
    fa: 'نشانی <b>Base URL</b> جدید برای سرویس‌دهندهٔ «{name}» را بفرستید (مثلاً <code>https://api.openai.com/v1</code>).',
  },
  'flow.apikey': { en: 'Step 4/8 · Send the <b>API key</b>.\n🔒 Your message will be deleted immediately after saving and stored encrypted. Send /skip if this endpoint needs no key.', fa: 'گام ۴ از ۸ · <b>کلید API</b> را بفرستید.\n🔒 پیام شما بلافاصله پس از ذخیره حذف و به‌صورت رمزنگاری‌شده نگهداری می‌شود. اگر این سرویس کلید نمی‌خواهد ‎/skip‎ را بفرستید.' },
  'flow.headers': { en: 'Step 5/8 · Optional <b>custom headers</b>, one per line as <code>Name: Value</code> (max 12). Auth/host/content headers are managed automatically. Send /skip for none.', fa: 'گام ۵ از ۸ · در صورت نیاز <b>هدرهای سفارشی</b> را در هر خط به شکل <code>Name: Value</code> بفرستید (حداکثر ۱۲ مورد). هدرهای احراز هویت، Host و Content به‌طور خودکار مدیریت می‌شوند. برای بدون هدر، ‎/skip‎ بفرستید.' },
  'flow.model': { en: 'Step 6/8 · Send the <b>default model id</b> (e.g. <code>gpt-4o-mini</code>), or /skip to choose later with /model.', fa: 'گام ۶ از ۸ · <b>نام مدل پیش‌فرض</b> را بفرستید (مثلاً <code>gpt-4o-mini</code>)، یا با ‎/skip‎ بعداً با ‎/model‎ انتخابش کنید.' },
  'flow.temperature': { en: 'Step 7/8 · <b>Temperature</b> between 0 and 2 (default 0.4), or /skip.', fa: 'گام ۷ از ۸ · <b>دمای مدل (Temperature)</b> بین ۰ تا ۲ (پیش‌فرض ۰٫۴)، یا ‎/skip‎.' },
  'flow.maxtokens': { en: 'Step 8/8 · <b>Max output tokens</b> between 256 and 32000 (default 2048), or /skip.', fa: 'گام ۸ از ۸ · <b>حداکثر توکن خروجی</b> بین ۲۵۶ تا ۳۲۰۰۰ (پیش‌فرض ۲۰۴۸)، یا ‎/skip‎.' },
  'flow.created': {
    en: '✅ Provider "<b>{name}</b>" ({protocol}) is ready{defaultNote}.\nBase URL: <code>{url}</code> · Model: {model} · temp {temp} · max tokens {maxTokens}\nNext: /model to pick a model for this chat, then send a message.',
    fa: '✅ سرویس‌دهندهٔ «<b>{name}</b>» ({protocol}) آماده است{defaultNote}.\nنشانی: <code>{url}</code> · مدل: {model} · دما {temp} · حداکثر توکن {maxTokens}\nگام بعدی: با ‎/model‎ مدل این گفت‌وگو را انتخاب کنید و بعد پیام بفرستید.',
  },
  'flow.default_note': { en: ' and set as default', fa: ' و به‌عنوان پیش‌فرض تعیین شد' },
  'flow.invalid_name': { en: 'Name must be 1-40 characters. Try again:', fa: 'نام باید بین ۱ تا ۴۰ نویسه باشد. دوباره بفرستید:' },
  'flow.invalid_url': { en: '⚠️ {reason}\nSend the Base URL again (or /cancel):', fa: '⚠️ {reason}\nنشانی Base URL را دوباره بفرستید (یا ‎/cancel‎):' },
  'flow.invalid_key': { en: 'API key looks too short or contains whitespace. Send it again, or /skip for no key.', fa: 'کلید API بیش از حد کوتاه است یا فاصله دارد. دوباره بفرستید یا برای بدون کلید ‎/skip‎ را بفرستید.' },
  'flow.invalid_headers': { en: '⚠️ {reason}\nSend the headers again or /skip:', fa: '⚠️ {reason}\nهدرها را دوباره بفرستید یا ‎/skip‎:' },
  'flow.invalid_model': { en: 'Model id must be 1-100 characters without spaces. Try again or /skip:', fa: 'نام مدل باید ۱ تا ۱۰۰ نویسه و بدون فاصله باشد. دوباره بفرستید یا ‎/skip‎:' },
  'flow.invalid_temp': { en: 'Send a number between 0 and 2 (e.g. 0.4), or /skip.', fa: 'عددی بین ۰ تا ۲ بفرستید (مثلاً ۰٫۴)، یا ‎/skip‎.' },
  'flow.invalid_maxtokens': { en: 'Send an integer between 256 and 32000, or /skip.', fa: 'عدد صحیحی بین ۲۵۶ تا ۳۲۰۰۰ بفرستید، یا ‎/skip‎.' },
  'flow.apikey_saved': { en: '🔑 API key saved (encrypted) for provider "{name}".', fa: '🔑 کلید API برای سرویس‌دهندهٔ «{name}» ذخیره و رمزنگاری شد.' },
  'flow.apikey_cleared': { en: 'API key removed from provider "{name}".', fa: 'کلید API از سرویس‌دهندهٔ «{name}» حذف شد.' },
  'flow.baseurl_saved': { en: '✅ Base URL of "{name}" updated to <code>{url}</code>.', fa: '✅ نشانی Base URL سرویس‌دهندهٔ «{name}» به <code>{url}</code> تغییر کرد.' },
  'flow.baseurl_usage': { en: 'Usage: /baseurl [provider id or name] — then send the new Base URL.', fa: 'روش استفاده: ‎/baseurl [شناسه یا نام سرویس‌دهنده]‎ — سپس نشانی جدید را بفرستید.' },
  'flow.apikey_usage': { en: 'Usage: /apikey [provider id or name] — then send the new API key (it will be deleted from chat).', fa: 'روش استفاده: ‎/apikey [شناسه یا نام سرویس‌دهنده]‎ — سپس کلید جدید را بفرستید (پیام از چت حذف می‌شود).' },
  'flow.protocol_label_openai': { en: 'OpenAI-compatible (/chat/completions)', fa: 'سازگار با OpenAI (‎/chat/completions‎)' },
  'flow.protocol_label_anthropic': { en: 'Anthropic-compatible (/messages)', fa: 'سازگار با Anthropic (‎/messages‎)' },
  'flow.protocol_label_responses': { en: 'OpenAI Responses (/responses)', fa: 'OpenAI Responses (‎/responses‎)' },

  /* model */
  'model.title': { en: '🧠 <b>Model for this chat</b>', fa: '🧠 <b>مدل این گفت‌وگو</b>' },
  'model.current': { en: 'Current: <code>{model}</code> via {provider}', fa: 'فعلی: <code>{model}</code> از {provider}' },
  'model.current_inherited': { en: 'Current: <code>{model}</code> via {provider} (inherited from agent/provider)', fa: 'فعلی: <code>{model}</code> از {provider} (به ارث رسیده از ایجنت یا سرویس‌دهنده)' },
  'model.current_none': { en: 'Current: no model selected yet.', fa: 'فعلی: هنوز مدلی انتخاب نشده است.' },
  'model.pick_provider': { en: 'Pick a provider to fetch its model list, choose a recently used model, or type a model id:', fa: 'یک سرویس‌دهنده برای دریافت فهرست مدل‌ها انتخاب کنید، از مدل‌های اخیر برگزینید یا نام مدل را دستی وارد کنید:' },
  'model.no_providers': { en: 'No provider configured. Add one first with /provider add.', fa: 'هنوز سرویس‌دهنده‌ای تنظیم نشده است. ابتدا با ‎/provider add‎ یکی اضافه کنید.' },
  'model.fetching': { en: 'Fetching models from {name}…', fa: 'در حال دریافت فهرست مدل‌ها از {name}…' },
  'model.fetched': { en: 'Models available on {name} ({count}). Pick one:', fa: 'مدل‌های موجود در {name} ({count}). یکی را انتخاب کنید:' },
  'model.fetch_empty': { en: '{name} did not return any model ids. Type one manually.', fa: 'سرویس‌دهندهٔ {name} هیچ نام مدلی برنگرداند. نام مدل را دستی وارد کنید.' },
  'model.fetch_failed': { en: 'Could not fetch models: {reason}', fa: 'دریافت فهرست مدل‌ها ممکن نشد: {reason}' },
  'model.asking_custom': { en: 'Send the model id to use with {name} (e.g. <code>gpt-4o-mini</code>).', fa: 'نام مدل را برای استفاده با {name} بفرستید (مثلاً <code>gpt-4o-mini</code>).' },
  'model.invalid': { en: 'Model id must be 1-100 characters without whitespace. Try again:', fa: 'نام مدل باید ۱ تا ۱۰۰ نویسه و بدون فاصله باشد. دوباره بفرستید:' },
  'model.selected': { en: '✅ Model set to <code>{model}</code> ({provider}) for this chat.', fa: '✅ مدل این گفت‌وگو روی <code>{model}</code> ({provider}) تنظیم شد.' },
  'model.agent_selected': { en: '✅ Default model of agent "{agent}" set to <code>{model}</code> ({provider}).', fa: '✅ مدل پیش‌فرض ایجنت «{agent}» روی <code>{model}</code> ({provider}) تنظیم شد.' },
  'model.reset': { en: '↩️ This chat now uses the agent/provider default model.', fa: '↩️ این گفت‌وگو اکنون از مدل پیش‌فرض ایجنت یا سرویس‌دهنده استفاده می‌کند.' },
  'model.reset_agent': { en: '↩️ Agent model override removed.', fa: '↩️ بازنویسی مدل ایجنت حذف شد.' },
  'model.by_provider': { en: 'Provider: <b>{provider}</b>', fa: 'سرویس‌دهنده: <b>{provider}</b>' },
  'model.recent_for_provider': { en: 'Recently used / remembered models:', fa: 'مدل‌های اخیر یا ذخیره‌شده:' },
  'model.provider_default': { en: 'Provider default model: <code>{model}</code>', fa: 'مدل پیش‌فرض سرویس‌دهنده: <code>{model}</code>' },
  'misc.cancelled': { en: 'Cancelled.', fa: 'لغو شد.' },
  'misc.budget_low': { en: 'Not enough request budget left for this click — please try again in a moment.', fa: 'بودجهٔ درخواست این کلیک کافی نیست — لطفاً چند لحظه بعد دوباره امتحان کنید.' },
  'model.page': { en: 'Page {page}', fa: 'صفحهٔ {page}' },

  /* agents */
  'agent.title': { en: '🧠 <b>Agents</b>', fa: '🧠 <b>ایجنت‌ها</b>' },
  'agent.current': { en: 'Active agent for this chat: <b>{name}</b>', fa: 'ایجنت فعال این گفت‌وگو: <b>{name}</b>' },
  'agent.hint': { en: 'Pick an agent to use for this chat. Each agent has its own instructions, tools and skills.', fa: 'ایجنت موردنظر برای این گفت‌وگو را انتخاب کنید. هر ایجنت دستورها، ابزارها و مهارت‌های خودش را دارد.' },
  'agent.switched': { en: '✅ Agent switched to <b>{name}</b>.', fa: '✅ ایجنت به <b>{name}</b> تغییر کرد.' },
  'agent.busy': { en: 'A task is still running in this chat. Wait or /cancel before switching agents.', fa: 'هنوز کاری در این گفت‌وگو در حال اجراست. پیش از تغییر ایجنت صبر کنید یا با ‎/cancel‎ کار را متوقف کنید.' },
  'agent.menu': { en: '<b>{name}</b>\n{description}\n\nTools: {toolCount} · Skills: {skills}', fa: '<b>{name}</b>\n{description}\n\nابزارها: {toolCount} · مهارت‌ها: {skills}' },
  'agent.edit_title': { en: '✏️ <b>Edit agent: {name}</b>', fa: '✏️ <b>ویرایش ایجنت: {name}</b>' },
  'agent.prompt_ask': { en: 'Send the new system instructions for agent "{name}" (plain text, max 4000 chars), or /cancel.', fa: 'دستورهای سیستمی جدید ایجنت «{name}» را بفرستید (متن ساده، حداکثر ۴۰۰۰ نویسه)، یا ‎/cancel‎.' },
  'agent.prompt_saved': { en: '✅ Instructions of "{name}" updated ({count} chars).', fa: '✅ دستورهای ایجنت «{name}» به‌روزرسانی شد ({count} نویسه).' },
  'agent.prompt_invalid': { en: 'Instructions must be 10-4000 characters. Try again or /cancel.', fa: 'دستورها باید بین ۱۰ تا ۴۰۰۰ نویسه باشد. دوباره بفرستید یا ‎/cancel‎.' },
  'agent.tools_title': { en: '🛠 <b>Tools for {name}</b> ({enabled}/{total} enabled)\nTap a tool to toggle it. ✅ = enabled. Skill-active restrictions apply on top of this list.', fa: '🛠 <b>ابزارهای {name}</b> ({enabled} از {total} فعال)\nبرای تغییر وضعیت روی ابزار بزنید. ✅ یعنی فعال. محدودیت مهارت‌های فعال هم روی این فهرست اعمال می‌شود.' },
  'agent.tools_saved': { en: 'Tool preferences updated.', fa: 'تنظیمات ابزارها ذخیره شد.' },
  'agent.custom_only': { en: 'Only the Custom agent\'s tools can be changed. Instructions can be edited on any agent; model overrides too.', fa: 'تنها ابزارهای ایجنت Custom قابل تغییرند. دستورها و مدل را می‌توان برای همهٔ ایجنت‌ها تغییر داد.' },
  'agent.reset_confirm': { en: 'Reset agent "{name}" to built-in defaults? Its instructions, tools, skills and model override will be replaced.', fa: 'ایجنت «{name}» به پیش‌فرض بازگردانده شود؟ دستورها، ابزارها، مهارت‌ها و مدل آن جایگزین می‌شوند.' },
  'agent.reset_done': { en: '♻️ Agent "{name}" was reset to built-in defaults.', fa: '♻️ ایجنت «{name}» به پیش‌فرض بازگردانده شد.' },
  'agent.choose_model_provider': { en: 'Choose the provider for the default model of agent "{name}":', fa: 'سرویس‌دهندهٔ مدل پیش‌فرض ایجنت «{name}» را انتخاب کنید:' },
  'agent.pick_agent_first': { en: 'Select an agent first with /agent.', fa: 'ابتدا با ‎/agent‎ یک ایجنت انتخاب کنید.' },

  /* skills */
  'skills.title': { en: '🧩 <b>Skills</b>', fa: '🧩 <b>مهارت‌ها</b>' },
  'skills.empty': { en: 'No skills installed yet. Use /skill install owner/repo.', fa: 'هنوز مهارتی نصب نشده است. با ‎/skill install owner/repo‎ یکی نصب کنید.' },
  'skills.hint': { en: 'Tap a skill to see details. ✅ enabled · ⛔ disabled · 📌 active in this chat.\nCommands: /skill show | enable | disable | use | unuse | install | update | remove', fa: 'برای دیدن جزئیات روی مهارت بزنید. ✅ فعال · ⛔ غیرفعال · 📌 فعال در این گفت‌وگو.\nفرمان‌ها: ‎/skill show | enable | disable | use | unuse | install | update | remove‎' },
  'skill.not_found': { en: 'Skill "{name}" not found. Use /skill list.', fa: 'مهارت «{name}» پیدا نشد. از ‎/skill list‎ استفاده کنید.' },
  'skill.detail': {
    en: '🧩 <b>{name}</b>{version}\n{description}\n\nStatus: {enabled} · Auto-activate: {auto} · In this chat: {used}\nSource: {source}\nTriggers: {triggers}\nTools: {tools}\nFiles: {files}\n\n<i>Guidance-only unless activated in the chat (📌); active skills restrict tools to the agent allowlist ∩ their declared tools.</i>',
    fa: '🧩 <b>{name}</b>{version}\n{description}\n\nوضعیت: {enabled} · فعال‌سازی خودکار: {auto} · در این گفت‌وگو: {used}\nمنبع: {source}\nکلیدواژه‌ها: {triggers}\nابزارها: {tools}\nفایل‌ها: {files}\n\n<i>مهارت تا وقتی در گفت‌وگو فعال نشود (📌) فقط راهنماست؛ مهارت فعال، ابزارها را به اشتراک ابزارهای ایجنت و ابزارهای اعلام‌شدهٔ خودش محدود می‌کند.</i>',
  },
  'skill.enabled': { en: '✅ Skill "{name}" enabled.', fa: '✅ مهارت «{name}» فعال شد.' },
  'skill.disabled': { en: '⛔ Skill "{name}" disabled.', fa: '⛔ مهارت «{name}» غیرفعال شد.' },
  'skill.auto_on': { en: 'Skill "{name}" auto-activation turned on.', fa: 'فعال‌سازی خودکار مهارت «{name}» روشن شد.' },
  'skill.auto_off': { en: 'Skill "{name}" auto-activation turned off.', fa: 'فعال‌سازی خودکار مهارت «{name}» خاموش شد.' },
  'skill.used': { en: '📌 Skill "{name}" is active in this chat. Its instructions are injected and its tool list restricts tools while active.', fa: '📌 مهارت «{name}» در این گفت‌وگو فعال شد. دستورهایش به مدل داده می‌شود و تا وقتی فعال است فهرست ابزارهایش ابزارها را محدود می‌کند.' },
  'skill.unused': { en: 'Skill "{name}" is no longer active in this chat.', fa: 'مهارت «{name}» دیگر در این گفت‌وگو فعال نیست.' },
  'skill.install_usage': { en: 'Usage: /skill install owner/repo[/path][@ref] — or a https://github.com/owner/repo/tree/branch/path URL.', fa: 'روش استفاده: ‎/skill install owner/repo[/path][@ref]‎ — یا نشانی ‎https://github.com/owner/repo/tree/branch/path‎.' },
  'skill.installing': { en: '📥 Installing skill from GitHub: {spec}…', fa: '📥 در حال نصب مهارت از گیت‌هاب: {spec}…' },
  'skill.installed': {
    en: '✅ Installed {count} skill(s) from {repo} (commit {commit}):\n{list}{notes}',
    fa: '✅ {count} مهارت از {repo} نصب شد (کامیت {commit}):\n{list}{notes}',
  },
  'skill.installed_none': { en: 'No skills were installed from {repo}.{notes}', fa: 'هیچ مهارتی از {repo} نصب نشد.{notes}' },
  'skill.install_notes': { en: '\nNotes:\n{notes}', fa: '\nیادداشت‌ها:\n{notes}' },
  'skill.updated': { en: '🔄 {message}', fa: '🔄 {message}' },
  'skill.update_all_done': { en: 'Update finished:\n{lines}', fa: 'به‌روزرسانی تمام شد:\n{lines}' },
  'skill.removed': { en: '🗑 Skill "{name}" removed.', fa: '🗑 مهارت «{name}» حذف شد.' },
  'skill.builtin_remove_hint': { en: 'Built-in skills cannot be removed; disable or reset them instead.', fa: 'مهارت‌های داخلی حذف نمی‌شوند؛ به‌جای حذف، غیرفعال یا بازنشانی‌شان کنید.' },
  'skill.manual_ask': {
    en: 'Send the full <b>SKILL.md</b> text (starting with a <code>---</code> YAML frontmatter block with name and description), or /cancel.\nExample:\n<pre>---\nname: my-skill\ndescription: What this skill helps with\ntools: file_list file_read\n---\nInstructions for the agent…</pre>',
    fa: 'متن کامل <b>SKILL.md</b> را بفرستید (با یک بلوک YAML با ‎---‎ شروع شود و نام و توضیح داشته باشد)، یا ‎/cancel‎.\nنمونه:\n<pre>---\nname: my-skill\ndescription: این مهارت به چه کاری کمک می‌کند\ntools: file_list file_read\n---\nدستورها برای ایجنت…</pre>',
  },
  'skill.manual_installed': { en: '✅ Skill "{name}" was saved to D1 ({updated}). {warnings}', fa: '✅ مهارت «{name}» در D1 ذخیره شد ({updated}). {warnings}' },
  'skill.manual_invalid': { en: '⚠️ {reason}\nSend a corrected SKILL.md or /cancel.', fa: '⚠️ {reason}\nنسخهٔ اصلاح‌شدهٔ SKILL.md را بفرستید یا ‎/cancel‎.' },
  'skill.debug_hint': { en: 'Use /skill list to see installed skills.', fa: 'برای دیدن مهارت‌های نصب‌شده از ‎/skill list‎ استفاده کنید.' },
  'skill.tools_none': { en: 'no restriction', fa: 'بدون محدودیت' },
  'skill.remove_confirm': { en: 'Remove skill <b>{name}</b>? Its stored instructions and files will be deleted from D1.', fa: 'مهارت <b>{name}</b> حذف شود؟ دستورها و فایل‌های ذخیره‌شدهٔ آن از D1 پاک می‌شوند.' },
  'skill.installing_url': { en: '📥 Fetching SKILL.md from {url}…', fa: '📥 در حال دریافت SKILL.md از {url}…' },
  'skill.url_installed': {
    en: '✅ Skill <b>{name}</b> installed from URL.\n{description}\nTools: {tools}\nSource: {url}{warnings}',
    fa: '✅ مهارت <b>{name}</b> از نشانی نصب شد.\n{description}\nابزارها: {tools}\nمنبع: {url}{warnings}',
  },
  'skill.url_updated': {
    en: '🔄 Skill <b>{name}</b> updated from URL.\n{description}\nTools: {tools}\nSource: {url}{warnings}',
    fa: '🔄 مهارت <b>{name}</b> از نشانی به‌روزرسانی شد.\n{description}\nابزارها: {tools}\nمنبع: {url}{warnings}',
  },
  'skill.upload_ask': {
    en: '📎 Send a <b>SKILL.md</b> file as a Telegram document (.md or .txt), or just paste its text here. /cancel to stop.\nYou can also send a direct HTTPS URL with <code>/skill install https://…/SKILL.md</code>.',
    fa: '📎 فایل <b>SKILL.md</b> را به‌صورت سند تلگرام (.md یا .txt) بفرستید یا متنش را همین‌جا بچسبانید. برای لغو ‎/cancel‎.\nهمچنین می‌توانید نشانی مستقیم HTTPS را با ‎/skill install https://…/SKILL.md‎ بفرستید.',
  },
  'skill.wizard.name': {
    en: '🧩 <b>New skill</b> (1/5)\nSend a short <b>name</b> (2-64 characters), e.g. <code>release-notes</code>. /cancel to stop.',
    fa: '🧩 <b>مهارت جدید</b> (۱ از ۵)\nیک <b>نام</b> کوتاه بفرستید (۲ تا ۶۴ نویسه)، مثلاً <code>release-notes</code>. برای لغو ‎/cancel‎.',
  },
  'skill.wizard.description': {
    en: '📝 (2/5) Send a <b>description</b> (8-1024 characters): what this skill helps with and when to use it.',
    fa: '📝 (۲ از ۵) یک <b>توضیح</b> بفرستید (۸ تا ۱۰۲۴ نویسه): این مهارت به چه کاری کمک می‌کند و چه زمانی استفاده شود.',
  },
  'skill.wizard.tools': {
    en: '🛠 (3/5) Optional: list <b>tool names</b> this skill may use (space or comma separated), or press Skip.\nWhen the skill is active, tools are restricted to these ∩ the agent\'s tools.\nAvailable: <code>{tools}</code>',
    fa: '🛠 (۳ از ۵) اختیاری: <b>نام ابزارها</b>یی را که این مهارت می‌تواند استفاده کند بنویسید (با فاصله یا کاما)، یا Skip را بزنید.\nوقتی مهارت فعال باشد، ابزارها به اشتراک این فهرست و ابزارهای ایجنت محدود می‌شوند.\nابزارهای موجود: <code>{tools}</code>',
  },
  'skill.wizard.triggers': {
    en: '🔑 (4/5) Optional: <b>trigger keywords</b> (comma separated) that suggest this skill automatically, or press Skip.',
    fa: '🔑 (۴ از ۵) اختیاری: <b>کلیدواژه‌های راه‌انداز</b> (با کاما جدا شده) که این مهارت را خودکار پیشنهاد می‌دهند، یا Skip را بزنید.',
  },
  'skill.wizard.instructions': {
    en: '📖 (5/5) Send the skill <b>instructions</b> for the agent (at least 20 characters). Plain text; Markdown is fine.',
    fa: '📖 (۵ از ۵) <b>دستورهای مهارت</b> برای ایجنت را بفرستید (حداقل ۲۰ نویسه). متن ساده یا Markdown.',
  },
  'skill.wizard.done': {
    en: '✅ Skill <b>{name}</b> saved ({updated}).\nTools: {tools}{warnings}\nActivate it in this chat with /skill use {name}.',
    fa: '✅ مهارت <b>{name}</b> ذخیره شد ({updated}).\nابزارها: {tools}{warnings}\nبا ‎/skill use {name}‎ آن را در این گفت‌وگو فعال کنید.',
  },
  'skill.wizard.invalid_name': { en: 'Name must be 2-64 characters. Try again or /cancel.', fa: 'نام باید ۲ تا ۶۴ نویسه باشد. دوباره بفرستید یا ‎/cancel‎.' },
  'skill.wizard.builtin_name': { en: '“{name}” is a built-in skill and cannot be overwritten. Pick another name or /cancel.', fa: '«{name}» یک مهارت داخلی است و قابل جایگزینی نیست. نام دیگری انتخاب کنید یا ‎/cancel‎.' },
  'skill.wizard.invalid_description': { en: 'Description must be 8-1024 characters. Try again or /cancel.', fa: 'توضیح باید ۸ تا ۱۰۲۴ نویسه باشد. دوباره بفرستید یا ‎/cancel‎.' },
  'skill.wizard.invalid_instructions': { en: 'Instructions must be at least 20 characters. Send more detail or /cancel.', fa: 'دستورها باید حداقل ۲۰ نویسه باشد. توضیح بیشتری بفرستید یا ‎/cancel‎.' },

  /* mcp */
  'mcp.empty': {
    en: '🔌 No MCP servers configured yet.\nAdd one with <code>/mcp add</code> (Streamable HTTP endpoint, HTTPS only). The agent can then list and call its tools with mcp_list / mcp_call.',
    fa: '🔌 هنوز هیچ سرور MCP تنظیم نشده است.\nبا ‎/mcp add‎ یکی اضافه کنید (نشانی Streamable HTTP، فقط HTTPS). ایجنت بعد از آن می‌تواند ابزارهایش را با mcp_list و mcp_call ببیند و صدا بزند.',
  },
  'mcp.hint': {
    en: 'Commands: /mcp list · add · refresh [id] · enable id · disable id · remove id\nMCP servers are external: their tool output is untrusted data. Headers are stored encrypted and never shown.',
    fa: 'فرمان‌ها: ‎/mcp list‎ · ‎add‎ · ‎refresh [id]‎ · ‎enable id‎ · ‎disable id‎ · ‎remove id‎\nسرورهای MCP بیرونی‌اند: خروجی ابزارهایشان دادهٔ نامعتبر است. هدرها رمزنگاری‌شده ذخیره می‌شوند و هرگز نمایش داده نمی‌شوند.',
  },
  'mcp.list': { en: '🔌 <b>MCP servers</b> ({count})\n{lines}\n\n{hint}', fa: '🔌 <b>سرورهای MCP</b> ({count})\n{lines}\n\n{hint}' },
  'mcp.not_found': { en: 'MCP server "{name}" not found. Use /mcp list.', fa: 'سرور MCP «{name}» پیدا نشد. از ‎/mcp list‎ استفاده کنید.' },
  'mcp.removed': { en: '🗑 MCP server "{name}" ({id}) removed.', fa: '🗑 سرور MCP «{name}» ({id}) حذف شد.' },
  'mcp.enabled': { en: '✅ MCP server "{name}" ({id}) enabled.', fa: '✅ سرور MCP «{name}» ({id}) فعال شد.' },
  'mcp.disabled': { en: '⛔ MCP server "{name}" ({id}) disabled.', fa: '⛔ سرور MCP «{name}» ({id}) غیرفعال شد.' },
  'mcp.budget_low': { en: '⏳ Not enough request budget left for an MCP refresh right now. Try again in a moment.', fa: '⏳ همین حالا بودجهٔ درخواست کافی برای تازه‌سازی MCP نمانده است. لحظه‌ای دیگر دوباره تلاش کنید.' },
  'mcp.no_tools': { en: 'The server returned no tools.', fa: 'سرور هیچ ابزاری برنگرداند.' },
  'mcp.refreshed': { en: '🔄 MCP server <b>{name}</b> ({id}): {count} tool(s).\n{list}', fa: '🔄 سرور MCP <b>{name}</b> ({id}): {count} ابزار.\n{list}' },
  'mcp.refreshed_all': { en: '🔄 MCP refresh finished:\n{lines}', fa: '🔄 تازه‌سازی MCP تمام شد:\n{lines}' },
  'mcp.added_not_refreshed': { en: 'Saved. Refresh it later with /mcp refresh to load its tools.', fa: 'ذخیره شد. بعداً با ‎/mcp refresh‎ ابزارهایش را بارگذاری کنید.' },
  'mcp.added_tools': { en: '{count} tool(s) loaded:\n{list}', fa: '{count} ابزار بارگذاری شد:\n{list}' },
  'mcp.added_no_tools': { en: 'Connected, but the server reports no tools.', fa: 'اتصال برقرار شد، اما سرور ابزاری گزارش نکرد.' },
  'mcp.added_refresh_failed': { en: 'Saved, but connecting to fetch tools failed: {reason}', fa: 'ذخیره شد، اما اتصال برای دریافت ابزارها ناموفق بود: {reason}' },
  'mcp.added': {
    en: '✅ MCP server <b>{name}</b> added (<code>{id}</code>).\n<code>{url}</code>\n{tools}\nThe agent can use it with mcp_list / mcp_call. Manage with /mcp.',
    fa: '✅ سرور MCP <b>{name}</b> اضافه شد (<code>{id}</code>).\n<code>{url}</code>\n{tools}\nایجنت می‌تواند با mcp_list و mcp_call از آن استفاده کند. مدیریت با ‎/mcp‎.',
  },
  'mcp.wizard.name': { en: '🔌 <b>Add MCP server</b> (1/3)\nSend a short display name (2-40 characters), e.g. <code>weather</code>. /cancel to stop.', fa: '🔌 <b>افزودن سرور MCP</b> (۱ از ۳)\nیک نام نمایشی کوتاه بفرستید (۲ تا ۴۰ نویسه)، مثلاً <code>weather</code>. برای لغو ‎/cancel‎.' },
  'mcp.wizard.url': { en: '🌐 (2/3) Send the server\'s <b>Streamable HTTP</b> endpoint URL (https://…, public host). /cancel to stop.', fa: '🌐 (۲ از ۳) نشانی <b>Streamable HTTP</b> سرور را بفرستید (https://… با میزبان عمومی). برای لغو ‎/cancel‎.' },
  'mcp.wizard.headers': {
    en: '🔑 (3/3) Optional: send authentication headers as <code>Name: Value</code> lines (e.g. <code>Authorization: Bearer …</code>), or press Skip.\n🔒 Your message is deleted right after reading and headers are stored encrypted. They are never shown again.',
    fa: '🔑 (۳ از ۳) اختیاری: هدرهای احراز هویت را به‌صورت خط‌های <code>Name: Value</code> بفرستید (مثلاً <code>Authorization: Bearer …</code>)، یا Skip را بزنید.\n🔒 پیام شما بلافاصله پس از خواندن حذف می‌شود و هدرها رمزنگاری‌شده ذخیره می‌شوند و دیگر نمایش داده نمی‌شوند.',
  },
  'mcp.wizard.invalid_name': { en: 'Name must be 2-40 characters. Try again or /cancel.', fa: 'نام باید ۲ تا ۴۰ نویسه باشد. دوباره بفرستید یا ‎/cancel‎.' },
  'mcp.wizard.invalid_url': { en: '⚠️ Invalid MCP URL: {reason}\nSend another https:// URL or /cancel.', fa: '⚠️ نشانی MCP نامعتبر است: {reason}\nنشانی https دیگری بفرستید یا ‎/cancel‎.' },
  'mcp.wizard.invalid_headers': { en: '⚠️ Invalid headers: {reason}\nSend corrected <code>Name: Value</code> lines or /cancel.', fa: '⚠️ هدرها نامعتبر است: {reason}\nخط‌های <code>Name: Value</code> اصلاح‌شده را بفرستید یا ‎/cancel‎.' },

  /* tools */
  'tools.title': { en: '🛠 <b>Tools available to {agent}</b>', fa: '🛠 <b>ابزارهای در دسترس {agent}</b>' },
  'tools.empty': { en: '(none)', fa: '(هیچ)' },
  'tools.restricted': {
    en: 'Active skill(s) {skills} restrict tools: {enabled} of {total} available.',
    fa: 'مهارت‌های فعال {skills} ابزارها را محدود کرده‌اند: {enabled} از {total} ابزار در دسترس است.',
  },
  'tools.footer': {
    en: '<b>Environment:</b> Cloudflare Workers Free — no shell, no Python, no npm. Code is written, patched and statically checked (acorn), never executed here. Use /skill use &lt;name&gt; to narrow tools through a skill.',
    fa: '<b>محیط اجرا:</b> Cloudflare Workers Free — بدون شل، پایتون و npm. کد نوشته، اصلاح و به‌صورت ایستا (acorn) بررسی می‌شود، اما اینجا اجرا نمی‌شود. با ‎/skill use <name>‎ می‌توانید ابزارها را از طریق یک مهارت محدود کنید.',
  },

  /* projects */
  'proj.title': { en: '📁 <b>Projects</b>', fa: '📁 <b>پروژه‌ها</b>' },
  'proj.empty': { en: 'No projects yet. Use <code>/project new name</code> or <code>/project import owner/repo</code> (public GitHub repositories import without a token).', fa: 'هنوز پروژه‌ای ندارید. از ‎/project new name‎ یا ‎/project import owner/repo‎ استفاده کنید (ورود مخزن‌های عمومی گیت‌هاب به توکن نیاز ندارد).' },
  'proj.hint': { en: 'Commands: /project new name · open name · files [prefix] · send path · diff [path] · changes · search text · import owner/repo [as name] · delete name', fa: 'فرمان‌ها: ‎/project new name‎ · ‎open name‎ · ‎files [prefix]‎ · ‎send path‎ · ‎diff [path]‎ · ‎changes‎ · ‎search text‎ · ‎import owner/repo [as name]‎ · ‎delete name‎' },
  'proj.opened': { en: '📂 Active project: <b>{name}</b> ({files} files, {kb} KB)', fa: '📂 پروژهٔ فعال: <b>{name}</b> ({files} فایل، {kb} کیلوبایت)' },
  'proj.open_not_found': { en: 'Project "{name}" not found. Use /project to see the list.', fa: 'پروژهٔ «{name}» پیدا نشد. فهرست را با ‎/project‎ ببینید.' },
  'proj.created': { en: '✅ Project "{name}" created and opened.', fa: '✅ پروژهٔ «{name}» ساخته و باز شد.' },
  'proj.needs_active': { en: 'No active project. Open one with /project open name or create one with /project new name.', fa: 'پروژهٔ فعالی ندارید. با ‎/project open name‎ یکی را باز کنید یا با ‎/project new name‎ بسازید.' },
  'proj.files_title': { en: '📄 Files in <b>{name}</b> ({count}):', fa: '📄 فایل‌های پروژهٔ <b>{name}</b> ({count}):' },
  'proj.files_empty': { en: 'Project "{name}" is empty.', fa: 'پروژهٔ «{name}» خالی است.' },
  'proj.file_not_found': { en: 'File "{path}" not found in project "{name}".', fa: 'فایل «{path}» در پروژهٔ «{name}» پیدا نشد.' },
  'proj.read_truncated': { en: '… [truncated: {shown} of {total} characters]. Use <code>/project send {path}</code> to get the full file.', fa: '… [بریده شد: {shown} از {total} نویسه]. برای دریافت کل فایل ‎/project send {path}‎ را بفرستید.' },
  'proj.no_changes': { en: 'No changes recorded in this project yet.', fa: 'هنوز تغییراتی در این پروژه ثبت نشده است.' },
  'proj.changes_title': { en: '🕘 Change history of <b>{name}</b>:', fa: '🕘 تاریخچهٔ تغییرات پروژهٔ <b>{name}</b>:' },
  'proj.diff_title': { en: '🧾 Latest diff: <b>{path}</b> — {summary}', fa: '🧾 آخرین دیف: <b>{path}</b> — {summary}' },
  'proj.diff_none': { en: 'No diff found for "{path}".', fa: 'دیفی برای «{path}» پیدا نشد.' },
  'proj.search_results': { en: '🔎 Matches for "{query}" ({count}):', fa: '🔎 نتایج جست‌وجوی «{query}» ({count}):' },
  'proj.search_none': { en: 'No matches for "{query}".', fa: 'نتیجه‌ای برای «{query}» پیدا نشد.' },
  'proj.delete_confirm': { en: 'Delete project <b>{name}</b> with all its files and history? This cannot be undone.', fa: 'پروژهٔ <b>{name}</b> با همهٔ فایل‌ها و تاریخچه‌اش حذف شود؟ این کار برگشت‌پذیر نیست.' },
  'proj.deleted': { en: '🗑 Project "{name}" deleted.', fa: '🗑 پروژهٔ «{name}» حذف شد.' },
  'proj.import_usage': { en: 'Usage: /project import owner/repo[/path] [as project name] [@ref]. Add @branch to import another branch. Public repositories work without a token; large archives may hit import limits (80 files / 1 MB).', fa: 'روش استفاده: ‎/project import owner/repo[/path] [as project name] [@ref]‎. برای شاخهٔ دیگر ‎@branch‎ را اضافه کنید. مخزن‌های عمومی بدون توکن کار می‌کنند؛ آرشیوهای بزرگ ممکن است به محدودیت ورود (۸۰ فایل / ۱ مگابایت) بخورند.' },
  'proj.importing': { en: '📥 Importing {spec} from GitHub…', fa: '📥 در حال ورود {spec} از گیت‌هاب…' },
  'proj.imported': { en: '✅ Imported {files} files ({kb} KB) from {repo} into project <b>{name}</b>.\n{extra}\nUse /project files to browse.', fa: '✅ {files} فایل ({kb} کیلوبایت) از {repo} در پروژهٔ <b>{name}</b> وارد شد.\n{extra}\nبرای مرور فایل‌ها ‎/project files‎ را بفرستید.' },
  'proj.import_failed': { en: '⚠️ Import failed: {reason}', fa: '⚠️ ورود ناموفق بود: {reason}' },
  'proj.new_ask': {
    en: 'Send a <b>name</b> for the new project (1-60 characters), or /cancel.',
    fa: '<b>نام پروژهٔ جدید</b> را بفرستید (۱ تا ۶۰ نویسه)، یا ‎/cancel‎.',
  },
  'proj.files_more': { en: '… and {count} more (use /project files prefix).', fa: '… و {count} مورد دیگر (از ‎/project files prefix‎ استفاده کنید).' },

  /* sessions */
  'sess.title': { en: '💬 <b>Chat sessions</b>', fa: '💬 <b>گفت‌وگوها</b>' },
  'sess.current': { en: 'Current session: <b>{title}</b> ({count} messages)', fa: 'گفت‌وگوی فعلی: <b>{title}</b> ({count} پیام)' },
  'sess.hint': { en: 'Tap a session to switch. Commands: /session new [title] · rename title · delete [id or number] · clear', fa: 'برای جابه‌جایی روی یک گفت‌وگو بزنید. فرمان‌ها: ‎/session new [title]‎ · ‎rename title‎ · ‎delete [id or number]‎ · ‎clear‎' },
  'sess.new_created': { en: '✅ New chat session started: <b>{title}</b>', fa: '✅ گفت‌وگوی جدید شروع شد: <b>{title}</b>' },
  'sess.switched': { en: '✅ Switched to session <b>{title}</b> ({count} messages).', fa: '✅ به گفت‌وگوی <b>{title}</b> ({count} پیام) منتقل شدید.' },
  'sess.not_found': { en: 'Session not found.', fa: 'گفت‌وگو پیدا نشد.' },
  'sess.renamed': { en: '✅ Session renamed to <b>{title}</b>.', fa: '✅ نام گفت‌وگو به <b>{title}</b> تغییر کرد.' },
  'sess.busy': { en: 'This session has a running task. Wait or /cancel first.', fa: 'این گفت‌وگو یک کار در حال اجرا دارد. اول صبر کنید یا با ‎/cancel‎ متوقفش کنید.' },
  'sess.delete_confirm': { en: 'Delete session "{title}" and all its messages? This cannot be undone.', fa: 'گفت‌وگوی «{title}» و همهٔ پیام‌هایش حذف شود؟ این کار برگشت‌پذیر نیست.' },
  'sess.deleted': { en: '🗑 Session "{title}" deleted.', fa: '🗑 گفت‌وگوی «{title}» حذف شد.' },
  'sess.clear_confirm': { en: 'Clear all messages of session "{title}"? The chat history will be erased (long-term memories stay).', fa: 'همهٔ پیام‌های گفت‌وگوی «{title}» پاک شود؟ تاریخچه از بین می‌رود (حافظهٔ بلندمدت می‌ماند).' },
  'sess.cleared': { en: '🧹 Session "{title}" was cleared.', fa: '🧹 گفت‌وگوی «{title}» پاک شد.' },
  'sess.no_current': { en: 'No active session.', fa: 'گفت‌وگوی فعالی وجود ندارد.' },
  'sess.default_title': { en: 'New chat', fa: 'گفت‌وگوی جدید' },

  /* memory */
  'mem.title': { en: '🧠 <b>Long-term memory</b>', fa: '🧠 <b>حافظهٔ بلندمدت</b>' },
  'mem.empty': { en: 'Long-term memory is empty. The agent saves useful facts with memory_save, or use /memory add text.', fa: 'حافظهٔ بلندمدت خالی است. ایجنت نکات مفید را با memory_save ذخیره می‌کند، یا شما با ‎/memory add text‎ چیزی اضافه کنید.' },
  'mem.hint': { en: 'Commands: /memory add text · search keywords · forget id · clear', fa: 'فرمان‌ها: ‎/memory add text‎ · ‎search keywords‎ · ‎forget id‎ · ‎clear‎' },
  'mem.saved': { en: '✅ Saved to memory (id: {id}).', fa: '✅ در حافظه ذخیره شد (شناسه: {id}).' },
  'mem.search_results': { en: '🔎 Memories matching "{query}" ({count}):', fa: '🔎 حافظه‌های مرتبط با «{query}» ({count}):' },
  'mem.search_none': { en: 'No memories found for "{query}".', fa: 'حافظه‌ای برای «{query}» پیدا نشد.' },
  'mem.forgotten': { en: '🗑 Memory {id} removed.', fa: '🗑 حافظهٔ {id} حذف شد.' },
  'mem.forget_none': { en: 'Memory {id} was not found.', fa: 'حافظهٔ {id} پیدا نشد.' },
  'mem.clear_confirm': { en: 'Delete ALL long-term memories? This cannot be undone.', fa: 'همهٔ حافظه‌های بلندمدت حذف شوند؟ این کار برگشت‌پذیر نیست.' },
  'mem.cleared': { en: '🧹 All long-term memories removed ({count}).', fa: '🧹 همهٔ حافظه‌های بلندمدت حذف شدند ({count}).' },
  'mem.usage_add': { en: 'Usage: /memory add &lt;text to remember&gt;', fa: 'روش استفاده: ‎/memory add <متن موردنظر>‎' },

  /* settings */
  'set.title': { en: '⚙️ <b>Settings</b>', fa: '⚙️ <b>تنظیمات</b>' },
  'set.lang': { en: 'Language: <b>{lang}</b>', fa: 'زبان: <b>{lang}</b>' },
  'set.github': { en: 'GitHub token: <b>{state}</b>\n{note}', fa: 'توکن گیت‌هاب: <b>{state}</b>\n{note}' },
  'set.github_set': { en: 'saved (encrypted) 🔑', fa: 'ذخیره‌شده (رمزنگاری‌شده) 🔑' },
  'set.github_unset': { en: 'not set', fa: 'ثبت نشده' },
  'set.github_note_set': { en: 'Public reads work without a token. With a token, private repositories and approved writes (issues, file commits) also work.', fa: 'خواندن مخزن‌های عمومی بدون توکن کار می‌کند. با توکن، مخزن‌های خصوصی و نوشتن‌های تأییدشده (ایشو و کامیت فایل) هم ممکن می‌شود.' },
  'set.github_note_unset': { en: 'Without a token you can read public repositories and import them (60 API requests/hour).', fa: 'بدون توکن می‌توانید مخزن‌های عمومی را بخوانید و وارد کنید (۶۰ درخواست API در ساعت).' },
  'set.lang_changed': { en: '✅ Language set to English.', fa: '✅ زبان به فارسی تغییر کرد.' },
  'set.github_prompt': { en: 'Send a GitHub Personal Access Token (classic or fine-grained).\n🔒 Message deleted immediately after saving; stored encrypted.\nIt is used only for GitHub API calls from your runs.', fa: 'یک توکن دسترسی شخصی گیت‌هاب (کلاسیک یا fine-grained) بفرستید.\n🔒 پیام بلافاصله پس از ذخیره حذف و رمزنگاری‌شده نگهداری می‌شود.\nفقط برای درخواست‌های API گیت‌هاب در اجراهای شما استفاده می‌شود.' },
  'set.github_invalid': { en: 'That does not look like a GitHub token (expected 20-255 characters without spaces). Try again or /cancel.', fa: 'این شبیه توکن گیت‌هاب نیست (باید ۲۰ تا ۲۵۵ نویسه و بدون فاصله باشد). دوباره بفرستید یا ‎/cancel‎.' },
  'set.github_saved': { en: '🔑 GitHub token saved (encrypted).', fa: '🔑 توکن گیت‌هاب ذخیره و رمزنگاری شد.' },
  'set.github_removed': { en: '🗑 GitHub token removed.', fa: '🗑 توکن گیت‌هاب حذف شد.' },
  'set.github_none': { en: 'No GitHub token is saved.', fa: 'هیچ توکن گیت‌هابی ذخیره نشده است.' },
  'set.menu': { en: 'Choose a setting:', fa: 'یک تنظیم را انتخاب کنید:' },

  /* misc */
  /* media & files */
  'media.too_large': {
    en: '⚠️ "{name}" is too large. The per-file limit is {limit} on Workers Free/D1 (files are stored in the database).',
    fa: '⚠️ «{name}» بیش از حد بزرگ است. سقف هر فایل در Workers Free/D1 برابر {limit} است (فایل‌ها در پایگاه‌داده ذخیره می‌شوند).',
  },
  'media.download_failed': { en: '⚠️ Could not download "{name}" from Telegram. Try sending it again.', fa: '⚠️ دریافت «{name}» از تلگرام ممکن نشد. دوباره بفرستید.' },
  'media.store_failed': { en: '⚠️ Could not store "{name}": {reason}', fa: '⚠️ ذخیرهٔ «{name}» ممکن نشد: {reason}' },
  'media.imported_note': {
    en: '📎 [Uploaded file: {name} — imported into project "{project}" as "{path}" ({chars} characters extracted){truncated}. Use file_read on that path to read or edit it.]',
    fa: '📎 [فایل بارگذاری‌شده: {name} — در پروژهٔ «{project}» با مسیر «{path}» وارد شد ({chars} نویسه استخراج شد){truncated}. برای خواندن یا ویرایش از file_read روی همان مسیر استفاده کنید.]',
  },
  'media.import_failed_note': {
    en: '📎 [Uploaded file: {name} — extracting/importing its text failed: {reason}. Its content is not available in the project.]',
    fa: '📎 [فایل بارگذاری‌شده: {name} — استخراج یا ورود متن آن ناموفق بود: {reason}. محتوایش در پروژه در دسترس نیست.]',
  },
  'media.truncated_suffix': { en: ' (text was truncated)', fa: ' (متن بریده شد)' },
  'media.image_prompt': { en: 'Please look at this image and respond.', fa: 'لطفاً این تصویر را ببین و پاسخ بده.' },
  'media.stored': {
    en: '📎 Saved <b>{name}</b> ({kind}, {size}).\nID: <code>{id}</code>\n{hint}',
    fa: '📎 <b>{name}</b> ذخیره شد ({kind}، {size}).\nشناسه: <code>{id}</code>\n{hint}',
  },
  'media.stored_hint': {
    en: 'Send it again with <code>/files send {id}</code>, or remove it with <code>/files delete {id}</code>. See /files for all stored files.',
    fa: 'برای دریافت دوباره ‎/files send {id}‎ را بفرستید یا با ‎/files delete {id}‎ حذفش کنید. فهرست همهٔ فایل‌ها با ‎/files‎.',
  },
  'media.stored_note': {
    en: '📎 [Attached file: {name} — {kind}, {size}, stored with id {id}. The owner can re-send it with /files send {id}.]',
    fa: '📎 [فایل پیوست: {name} — {kind}، {size}، با شناسهٔ {id} ذخیره شد. مالک می‌تواند با ‎/files send {id}‎ دوباره دریافتش کند.]',
  },
  'media.non_text_note': {
    en: 'Note: this file format (video/audio/PDF/etc.) cannot be analyzed on Workers Free; only its name, type and size are known. Do not pretend to have seen its content.',
    fa: 'نکته: این قالب فایل (ویدیو/صدا/PDF/…) در Workers Free قابل تحلیل نیست؛ فقط نام، نوع و اندازهٔ آن معلوم است. ادعا نکن محتوایش را دیده‌ای.',
  },
  'files.empty': {
    en: '🗂 No stored files yet. Send a document, photo, video or voice message and I will keep it (up to {limit} per file).',
    fa: '🗂 هنوز فایلی ذخیره نشده است. سند، عکس، ویدیو یا پیام صوتی بفرستید تا نگهش دارم (حداکثر {limit} برای هر فایل).',
  },
  'files.title': { en: '🗂 <b>Stored files</b> ({count})\n{lines}\n\n{hint}', fa: '🗂 <b>فایل‌های ذخیره‌شده</b> ({count})\n{lines}\n\n{hint}' },
  'files.hint': { en: 'Commands: /files list · send id · delete id · info id', fa: 'فرمان‌ها: ‎/files list‎ · ‎send id‎ · ‎delete id‎ · ‎info id‎' },
  'files.item': { en: '• <code>{id}</code> — {kind} · {name} · {size} · {date}', fa: '• <code>{id}</code> — {kind} · {name} · {size} · {date}' },
  'files.not_found': { en: 'File "{id}" was not found. Use /files to see stored files.', fa: 'فایل «{id}» پیدا نشد. فهرست را با ‎/files‎ ببینید.' },
  'files.info': {
    en: '🗂 <b>{name}</b>\nID: <code>{id}</code>\nKind: {kind} · MIME: {mime}\nSize: {size}\nStored: {date}',
    fa: '🗂 <b>{name}</b>\nشناسه: <code>{id}</code>\nنوع: {kind} · MIME: {mime}\nاندازه: {size}\nزمان ذخیره: {date}',
  },
  'files.sent': { en: '📤 {name} sent.', fa: '📤 {name} ارسال شد.' },
  'files.send_failed': { en: '⚠️ Telegram could not send "{name}": {reason}', fa: '⚠️ تلگرام نتوانست «{name}» را بفرستد: {reason}' },
  'files.deleted': { en: '🗑 File <code>{id}</code> ({name}) deleted.', fa: '🗑 فایل <code>{id}</code> ({name}) حذف شد.' },
  'files.usage': { en: 'Usage: /files [list] · /files send &lt;id&gt; · /files delete &lt;id&gt; · /files info &lt;id&gt;', fa: 'روش استفاده: ‎/files [list]‎ · ‎/files send <id>‎ · ‎/files delete <id>‎ · ‎/files info <id>‎' },

  /* misc */
  'misc.chat_only': { en: 'Use this bot in a private chat.', fa: 'این ربات را در چت خصوصی استفاده کنید.' },
  'misc.unsupported': { en: 'I can only handle text messages, commands and button clicks here. Send me a text request.', fa: 'اینجا فقط پیام متنی، فرمان و کلیک دکمه را می‌توانم پردازش کنم. درخواست‌تان را متنی بفرستید.' },
  'misc.not_allowed': {
    en: '⛔ This bot is private. Your numeric Telegram ID is <code>{id}</code>.\nAsk the owner to add this exact number to TELEGRAM_OWNER_ID (comma-separated), then send /start again.',
    fa: '⛔ این ربات خصوصی است. شناسهٔ عددی تلگرام شما <code>{id}</code> است.\nاز مالک بخواهید همین عدد را (با کاما جدا شده) به TELEGRAM_OWNER_ID اضافه کند و سپس دوباره /start بفرستید.',
  },
  'misc.processing': { en: 'Processing…', fa: 'در حال پردازش…' },
  'misc.busy_button': { en: 'Please wait for the current operation to finish.', fa: 'لطفاً تا پایان عملیات فعلی صبر کنید.' },
  'misc.none': { en: 'none', fa: 'هیچ' },
  'misc.all': { en: 'all', fa: 'همه' },
  'misc.unknown': { en: 'unknown', fa: 'نامشخص' },
};

export type StringKey = keyof typeof STRINGS;

/** Returns the localized string with {placeholders} substituted. Falls back to English, then the key. */
export function t(lang: Lang, key: string, params: Record<string, string | number | boolean | null | undefined> = {}): string {
  const pair = STRINGS[key];
  let raw = pair ? pair[lang] || pair.en : key;
  if (params && Object.keys(params).length) {
    raw = raw.replace(/\{(\w+)\}/g, (_m, name: string) => {
      const v = params[name];
      return v === undefined || v === null ? '' : String(v);
    });
  }
  return raw;
}

export function hasString(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(STRINGS, key);
}

export function languageName(lang: Lang): string {
  return lang === 'fa' ? 'فارسی' : 'English';
}

export function guessLanguage(languageCode: string | undefined | null): Lang {
  return typeof languageCode === 'string' && languageCode.toLowerCase().startsWith('fa') ? 'fa' : 'en';
}
