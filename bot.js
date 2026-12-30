// Telegram sales bot + Bakong KHQR + one-time "request to join" invite link.
//
// Railway variables:
//   BOT_TOKEN, DATABASE_URL
//   BAKONG_TOKEN, BAKONG_ACCOUNT_ID, BAKONG_MERCHANT_NAME, (BAKONG_MERCHANT_CITY)
//   DONE_PAID_CHANNEL_ID  REQUIRED: only members of this channel can use /start and buy; the bot must be admin there
//   AI_CHANNEL_ID   id of the private channel/group for the product (e.g. -1001234567890); the bot must be admin with "Invite users"
//   QR_SECONDS      optional, QR lifetime in seconds (default 10800 = 3 hours)
//   DEBUG_ERRORS    optional, set to 1 while testing to see the real error reason in the chat
//   QR_COUNTDOWN_STEP optional, seconds between live countdown edits (default 3; Telegram may rate-limit below 2)
//   ADMIN_IDS       your Telegram user id (several: comma separated). Send /id to the bot to see yours. Then use /admin in the bot.
//   AUTO_CHECKS    optional, seconds of automatic checks, e.g. "45" (default: none, button-only); empty = only the "I have paid" button checks

const { Telegraf, Markup, Telegram } = require('telegraf');
const autoclean = require('./autoclean'); // delete the buyer's chat messages after he joined
const { Pool } = require('pg');
const QRCode = require('qrcode');
// ---------- PaylinkAPI (paste of paylink.js + pay.js, so this one file is enough) ----------
// PAYLINK_API_KEY set -> PaylinkAPI (no daily call limit); not set -> direct Bakong exactly as before.
const bakongDirect = require('./bakong');
const PAYLINK_BASE_URL = (process.env.PAYLINK_API_BASE_URL || 'https://paylinkapibank.com').replace(/\/+$/, '');

function paylinkEnabled() { return Boolean(process.env.PAYLINK_API_KEY); }
function paylinkDegraded() { return false; }

async function paylinkPost(path, payload, extraHeaders) {
    try {
        const res = await fetch(PAYLINK_BASE_URL + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.PAYLINK_API_KEY}`, ...(extraHeaders || {}) },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10000)
        });
        let body = null;
        try { body = await res.json(); } catch (e) { /* non-JSON body */ }
        return { res, body };
    } catch (err) {
        return { error: 'network: ' + err.message };
    }
}

/** Create a USD KHQR for one order. Async (calls the gateway). @returns {{ qr: string, md5: string }} md5 = the gateway's tranId */
async function paylinkCreateKhqr({ amount, billNumber }) {
    const orderId = String(billNumber);
    const r = await paylinkPost('/api/payment/generate-qr',
        { amount: Number(Number(amount).toFixed(2)), currency: 'USD', orderId },
        { 'Idempotency-Key': orderId });
    if (r.error) throw new Error('Paylink: ' + r.error);
    const b = r.body || {};
    const tranId = b.tranId || b.transactionId;
    if (!r.res.ok || b.success === false || !b.qrString || !tranId) {
        throw new Error(`Paylink generate-qr failed: HTTP ${r.res.status} ${b.message || b.error || ''}`);
    }
    return { qr: b.qrString, md5: String(tranId) };
}

/** @returns {Promise<{ state: 'PAID'|'UNPAID'|'QUOTA'|'ERROR', detail?: string }>} */
async function paylinkCheckPaid(tranId) {
    const r = await paylinkPost('/api/payment/check', { tranId });
    if (r.error) return { state: 'ERROR', detail: r.error };
    const { res, body } = r;
    if (res.status === 429) return { state: 'QUOTA', detail: 'Paylink rate limit (HTTP 429), try again in a moment' };
    if (res.status === 401 || res.status === 403) return { state: 'ERROR', detail: `HTTP ${res.status} (API key invalid)` };
    if (res.status >= 500) return { state: 'ERROR', detail: `HTTP ${res.status} (Paylink busy)` };
    if (!body) return { state: 'ERROR', detail: `HTTP ${res.status} with no JSON` };
    if (body.status === 'PAID' || body.paid === true) return { state: 'PAID' };
    if (body.status === 'PENDING') return { state: 'UNPAID' };
    return { state: 'ERROR', detail: `HTTP ${res.status}: ${body.message || body.error || JSON.stringify(body).slice(0, 120)}` };
}

const bakong = paylinkEnabled()
    ? { ...bakongDirect, isEnabled: paylinkEnabled, degraded: paylinkDegraded, createKhqr: paylinkCreateKhqr, checkPaid: (tranId) => paylinkCheckPaid(tranId) }
    : bakongDirect;

const admin = require('./admin'); // admin panel (/admin): price, texts, buttons, messages to customers
const { renderKhqrCard } = require('./qrcard'); // loaded at startup: canvas + font registration used to happen on the FIRST purchase (slow)

// ---------- Products: add more here ----------
const PRODUCTS = {
    ai1: {
        title: 'រឿង ai - បកប្រែជាភាសាខ្មែរ',
        price: 3,
        channelId: process.env.AI_CHANNEL_ID
    }
};

const WELCOME = 'សូមស្វាគមន៍មកកាន់ រឿងភាគ aiDrama ! 👋\nសូមបងចុចប៊ូតុងខាងក្រោមដើម្បីទិញ៖';
const QR_HELP = 'ស្កេនបង់តាម ធនាគារណាមួយ\nសូមចុចប៊ូតុងខាងក្រោមបន្ទាប់ពីបងបង់រួច ដើម្បីទទួលលីង Channel VIP ។';

const QR_SECONDS = Number(process.env.QR_SECONDS) || 10800; // 3 hours
// Button-only mode (default): Bakong is asked ONLY when the buyer presses "I have paid" (saves quota).
// Optional extras: AUTO_CHECKS="45" = automatic check 45 s after creation; FINAL_CHECK=1 = one last check right after the QR expires.
// Default: exactly ONE automatic Bakong check, 10 s before the QR expires (only runs if the order is still unpaid; the buyer need not press anything).
const AUTO_CHECKS_SEC = process.env.AUTO_CHECKS !== undefined
    ? process.env.AUTO_CHECKS.split(',').map(Number).filter(n => n > 0)
    : [Math.max(1, QR_SECONDS - 10)];
const FINAL_CHECK = process.env.FINAL_CHECK === '1';
const FINAL_GRACE_SEC = Number(process.env.FINAL_GRACE_SEC) || 3; // wait this long after expiry so a last-second payment has reached Bakong
// Anti-abuse: pressing "I have paid" without having paid. After this many such presses in one day (Phnom Penh time), the buyer waits until tomorrow.
const MAX_FALSE_CLAIMS = process.env.MAX_FALSE_CLAIMS !== undefined ? Number(process.env.MAX_FALSE_CLAIMS) : 3; // 0 = no limit
const BLOCK_TEXT = `⛔ បងបានចុច "ខ្ញុំបានបង់ប្រាក់រួចរាល់ហើយ" ${MAX_FALSE_CLAIMS} ដងហើយ តែមិនទាន់ឃើញការបង់ប្រាក់។\nសូមរង់ចាំដល់ថ្ងៃស្អែក។ បើបានបង់ប្រាក់ពិតមែន សូមទាក់ទងអ្នកគ្រប់គ្រង។`;
const CHECK_COOLDOWN_MS = 10000;
// Anti-abuse: after this many QR codes that expired UNPAID in one day (Phnom Penh time), no new QR is made until tomorrow.
const MAX_EXPIRED_QR = process.env.MAX_EXPIRED_QR !== undefined ? Number(process.env.MAX_EXPIRED_QR) : 3; // 0 = no limit
const COUNTDOWN_STEP = Math.max(1, Number(process.env.QR_COUNTDOWN_STEP) || 3); // seconds between caption edits

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL && !/localhost|railway\.internal/.test(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : false, keepAlive: true, idleTimeoutMillis: 0 });
setInterval(() => pool.query('SELECT 1').catch(() => {}), 4 * 60 * 1000).unref();
const bot = new Telegraf(process.env.BOT_TOKEN);
autoclean.attach(bot, Telegram, pool); // must stay before every other handler
const lastCheck = new Map(); // order id -> last time the buyer pressed verify
const DEBUG = process.env.DEBUG_ERRORS === '1'; // DEBUG_ERRORS=1 shows the real error reason in the chat (for testing only)
// Never fail silently: log the full error and tell the user something went wrong.
function guard(fn) {
    return async (ctx) => {
        try { await fn(ctx); }
        catch (e) {
            console.error('handler error:', e.stack || e.message);
            if (/query is too old|query ID is invalid/i.test(String(e.message))) return; // stale button press, nothing to tell the user
            try { await ctx.answerCbQuery(); } catch (_) { /* already answered or too old */ }
            await ctx.reply('⚠️ មានបញ្ហាបច្ចេកទេស សូមព្យាយាមម្តងទៀត' + (DEBUG ? `\n${String(e.message).slice(0, 200)}` : '')).catch(() => {});
        }
    };
}

admin.register(bot, guard); // /admin panel and /id (was never registered, so /admin did nothing)

async function initDb() {
    await pool.query(`CREATE TABLE IF NOT EXISTS bot_orders (
        id SERIAL PRIMARY KEY,
        tg_user_id BIGINT NOT NULL,
        product_id TEXT NOT NULL,
        amount NUMERIC(10,2) NOT NULL,
        qr TEXT NOT NULL,
        md5 VARCHAR(64) UNIQUE NOT NULL,
        status TEXT NOT NULL DEFAULT 'AWAITING',   -- AWAITING | PAID | JOINED | EXPIRED
        invite_link TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL,
        paid_at TIMESTAMPTZ
    )`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_bot_orders_link ON bot_orders (invite_link)');
    await pool.query('ALTER TABLE bot_orders ADD COLUMN IF NOT EXISTS msg_chat BIGINT, ADD COLUMN IF NOT EXISTS msg_id BIGINT, ADD COLUMN IF NOT EXISTS joined_at TIMESTAMPTZ'); // where the QR message is, so it can be cleaned up after a restart
    await pool.query('CREATE TABLE IF NOT EXISTS bot_claims (tg_user_id BIGINT NOT NULL, day TEXT NOT NULL, n INT NOT NULL DEFAULT 0, PRIMARY KEY (tg_user_id, day))');
    await pool.query('ALTER TABLE bot_orders ALTER COLUMN md5 TYPE TEXT'); // Paylink transaction ids can be longer than 64 chars
    await bakong.init(pool);
}

// ---------- Clean group: delete service messages ("X was accepted to the group", "changed group photo", joins, leaves, pins...) ----------
// Needs: bot is admin in the group with the "Delete messages" right.
// forum_topic_created is NOT here on purpose: it is the first message of a topic, and deleting it can delete the topic.
const SERVICE_FIELDS = ['new_chat_members', 'left_chat_member', 'new_chat_title', 'new_chat_photo', 'delete_chat_photo', 'pinned_message',
    'forum_topic_edited', 'forum_topic_closed', 'forum_topic_reopened', 'general_forum_topic_hidden', 'general_forum_topic_unhidden',
    'video_chat_scheduled', 'video_chat_started', 'video_chat_ended', 'video_chat_participants_invited', 'message_auto_delete_timer_changed', 'boost_added'];
const CLEAN_CHATS = new Set(Object.values(PRODUCTS).map(p => String(p.channelId)).filter(x => x && x !== 'undefined'));
// Is this user an admin/owner of the group? Cached 60 s per user so busy groups do not cause many API calls.
const adminCache = new Map(); // "chatId:userId" -> { admin, exp }
async function isGroupAdmin(telegram, chatId, userId) {
    const key = chatId + ':' + userId, hit = adminCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.admin;
    const m = await telegram.getChatMember(chatId, userId);
    const admin = m.status === 'creator' || m.status === 'administrator';
    adminCache.set(key, { admin, exp: Date.now() + 60 * 1000 });
    if (adminCache.size > 5000) adminCache.clear();
    return admin;
}

// In the product group: delete service messages AND every message written by a non-admin. Admins (and the bot) can still write.
bot.use(async (ctx, next) => {
    const m = ctx.message;
    if (!m || !ctx.chat || ctx.chat.type === 'private' || !CLEAN_CHATS.has(String(ctx.chat.id))) return next();

    const del = async () => { try { await ctx.deleteMessage(); } catch (e) { console.error('group delete:', e.message); } };
    if (SERVICE_FIELDS.some(f => m[f] !== undefined)) return del();

    if (m.is_automatic_forward) return;                                                   // post forwarded from the linked channel
    if (m.sender_chat && String(m.sender_chat.id) === String(ctx.chat.id)) return;        // admin writing anonymously
    if (m.from && ctx.botInfo && m.from.id === ctx.botInfo.id) return;                    // the bot itself
    if (!m.from) return;

    let admin = true; // if the check fails, never delete by mistake
    try { admin = await isGroupAdmin(ctx.telegram, ctx.chat.id, m.from.id); }
    catch (e) { console.error('admin check:', e.message); }
    if (!admin) return del();
    return next();
});

// ---------- Gate: only members of the "Done Paid" channel may buy ----------
const GATE_CHANNEL_ID = (process.env.DONE_PAID_CHANNEL_ID || '').trim();
// Checked on every /start and every buy. If Telegram cannot confirm membership, the answer is NO.
async function inDonePaid(telegram, uid) {
    try {
        const m = await telegram.getChatMember(GATE_CHANNEL_ID, uid);
        return ['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.is_member === true);
    } catch (e) {
        console.error('done-paid check:', e.message);
        return false;
    }
}

// ---------- /start ----------
// The product button sits under the message box (reply keyboard), not inside a message.
const buttonText = p => `${p.title} តម្លៃ ${p.price}$`;
async function showProducts(ctx) {
    const products = Object.entries(PRODUCTS);
    const rows = products.map(([id, p]) => [Markup.button.callback(buttonText(p), `buy:${id}`)]);
    const inline = Markup.inlineKeyboard([...rows, ...admin.urlRows(admin.S.buttons)]);
    // One message cannot carry both kinds of buttons, so the welcome text is split (no extra text added):
    // first line -> bottom keyboard, the rest -> button on the message.
    const [first, ...rest] = String(admin.S.welcome || WELCOME).split('\n');
    await ctx.reply(first, Markup.keyboard(products.map(([, p]) => [buttonText(p)])).resize().oneTime());
    return ctx.reply(rest.join('\n').trim() || '👇', inline);
}
bot.start(guard(async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    if (!(await inDonePaid(ctx.telegram, ctx.from.id))) return; // not a member: stay completely silent
    return showProducts(ctx);
}));

// ---------- Buy: show KHQR (2 minutes, auto-checked at 30 s and 60 s) ----------
function payKeyboard(id) {
    return Markup.inlineKeyboard([[Markup.button.callback('✅ ខ្ញុំបានបង់ប្រាក់រួចរាល់ហើយ', `chk:${id}`)]]);
}
function fmtSecs(s) { return s >= 60 && s % 60 === 0 ? `${s / 60} នាទី` : `${s} វិនាទី`; }

// Telegraf's own file upload hung with "socket hang up" on Railway, so photos are uploaded with Node's built-in fetch/FormData instead.
async function sendPhotoNative(chatId, png, caption, replyMarkup) {
    const fd = new FormData();
    fd.append('chat_id', String(chatId));
    fd.append('caption', caption);
    if (replyMarkup) fd.append('reply_markup', JSON.stringify(replyMarkup));
    fd.append('photo', new Blob([png], { type: 'image/png' }), 'khqr.png');
    let res;
    for (let attempt = 1; ; attempt++) { // "fetch failed" = the connection to Telegram dropped: try up to 3 times
        try { res = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendPhoto`, { method: 'POST', body: fd, signal: AbortSignal.timeout(25000) }); break; }
        catch (e) {
            console.error(`sendPhoto attempt ${attempt}:`, e.message, (e.cause && (e.cause.code || e.cause.message)) || '');
            if (attempt >= 3 || e.name !== 'TypeError') throw e;
            await new Promise(r => setTimeout(r, attempt * 1000));
        }
    }
    const j = await res.json().catch(() => null);
    if (!j || !j.ok) throw new Error('sendPhoto: ' + (j && j.description ? j.description : 'HTTP ' + res.status));
    return j.result;
}

// 3 h QR: show hours/minutes while far away, seconds only in the last minute
function fmtLeft(secs) {
    if (QR_SECONDS > 600) { // long QR (default 3 h): hours/minutes while far away, seconds only in the last minute
        if (secs >= 3600) { const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60); return `${h} ម៉ោង` + (m ? ` ${m} នាទី` : ''); }
        if (secs > 60) return `${Math.ceil(secs / 60)} នាទី`;
    }
    return `${secs} វិនាទី`; // short QR (10 minutes or less): always count in seconds
}

function qrCaption(p, o, secs, mode) {
    const head = `💳 ${p.title}\n💵 ទឹកប្រាក់: $${Number(o.amount).toFixed(2)}\n`;
    if (mode === 'paid') return '✅ បង់ប្រាក់រួចរាល់';
    if (mode === 'expired') return head + '⌛ QR ផុតកំណត់ហើយ។ បើអ្នកបានបង់រួចហើយ សូមចុចប៊ូតុងខាងក្រោម។';
    return head + `⏳ QR ផុតកំណត់ក្នុង ${fmtLeft(secs)}\n\n${admin.S.qrHelp || QR_HELP}`;
}

async function sendQr(telegram, chatId, o) {
    const p = PRODUCTS[o.product_id];
    let png;
    try { // KHQR card in the same design as the shop's /qr page; falls back to a plain QR if it cannot be drawn
        png = renderKhqrCard({ qr: o.qr, name: bakong.defaultMerchantName(), amount: o.amount, currency: 'USD' });
    } catch (e) {
        console.error('card render failed, sending plain QR:', e.stack || e.message);
        png = await QRCode.toBuffer(o.qr, { width: 600, margin: 2 });
    }
    const secs = Math.max(1, Math.ceil((new Date(o.expires_at) - Date.now()) / 1000));
    const m = await sendPhotoNative(chatId, png, qrCaption(p, o, secs), payKeyboard(o.id).reply_markup);
    return { chatId, messageId: m.message_id };
}

// ---------- Live countdown: the QR caption is edited every few seconds until paid / expired ----------
const finalDone = new Set(); // order ids whose final check already started
const liveQr = new Map(); // order id -> Set of live message states (the same order can be shown in more than one message)

function qrEdit(st, text, withButton, force) {
    if (!force && (st.busy || Date.now() < st.pauseUntil)) return st.chain; // skip a tick instead of piling up edits
    st.busy = true;
    st.chain = st.chain.then(async () => {
        if (st.done && !force) { st.busy = false; return; }
        const extra = withButton ? payKeyboard(st.o.id) : { reply_markup: { inline_keyboard: [] } };
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                await st.telegram.editMessageCaption(st.msg.chatId, st.msg.messageId, undefined, text, extra);
                break;
            } catch (e) {
                const wait = e.response && e.response.parameters && e.response.parameters.retry_after;
                if (wait) { // Telegram flood limit: pause the countdown; the final edit waits and retries once
                    st.pauseUntil = Date.now() + wait * 1000 + 500;
                    if (force && attempt === 0) { await new Promise(r => setTimeout(r, wait * 1000 + 500)); continue; }
                } else if (/message to edit not found|message can't be edited|chat not found/i.test(String(e.message))) {
                    st.done = true; // the buyer deleted the QR message: stop editing it
                    const set = liveQr.get(st.o.id); if (set) { set.delete(st); if (!set.size) liveQr.delete(st.o.id); }
                } else if (!/not modified/i.test(String(e.message))) console.error('qr edit:', e.message);
                break;
            }
        }
        st.busy = false;
    });
    return st.chain;
}

// Deletes the QR message (after paid / expired) so the chat stays clean.
function qrDelete(st) {
    st.done = true;
    st.chain = st.chain.then(async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
            try { await st.telegram.deleteMessage(st.msg.chatId, st.msg.messageId); pool.query('UPDATE bot_orders SET msg_id=NULL WHERE id=$1 AND msg_id=$2', [st.o.id, st.msg.messageId]).catch(() => {}); break; }
            catch (e) {
                const wait = e.response && e.response.parameters && e.response.parameters.retry_after;
                if (wait && attempt === 0) { await new Promise(r => setTimeout(r, wait * 1000 + 500)); continue; }
                if (!/not found|can't be deleted/i.test(String(e.message))) console.error('qr delete:', e.message);
                break;
            }
        }
    });
    return st.chain;
}

function startCountdown(telegram, o, msg) {
    const p = PRODUCTS[o.product_id];
    const st = { telegram, o, msg, done: false, busy: false, chain: Promise.resolve(), pauseUntil: 0 };
    if (!liveQr.has(o.id)) liveQr.set(o.id, new Set());
    liveQr.get(o.id).add(st);
    const end = new Date(o.expires_at).getTime();

    const tick = async () => {
        if (st.done) return;
        const left = Math.ceil((end - Date.now()) / 1000);
        if (left <= 0) {
            st.done = true;
            const set = liveQr.get(o.id); if (set) { set.delete(st); if (!set.size) liveQr.delete(o.id); }
            try { // time is over: one last Bakong check (so a payment in the final seconds is not lost), then delete the QR if still unpaid
                let r = await pool.query('SELECT * FROM bot_orders WHERE id=$1', [o.id]);
                if (r.rows[0] && r.rows[0].status === 'AWAITING') {
                    if (FINAL_CHECK && !finalDone.has(o.id)) {
                        finalDone.add(o.id); // several messages of one order: only one final check
                        setTimeout(() => finalDone.delete(o.id), 60000).unref();
                        await new Promise(res => setTimeout(res, FINAL_GRACE_SEC * 1000));
                        r = await pool.query("SELECT * FROM bot_orders WHERE id=$1 AND status='AWAITING'", [o.id]);
                        if (r.rows.length) await settle(telegram, r.rows[0], 'final'); // PAID -> settle issues the link and deletes the other QR messages
                    }
                    await qrDelete(st);
                }
            } catch (e) { console.error('final check:', e.message); await qrDelete(st); }
            return;
        }
        qrEdit(st, qrCaption(p, o, left), true, false);
        // far from the end: edit once a minute (3 h x 3 s edits would hit Telegram's flood limit); last 2 minutes: every COUNTDOWN_STEP seconds
        const step = (left > 120 && QR_SECONDS > 600) ? Math.min(60, left - 120) : Math.min(COUNTDOWN_STEP, left);
        setTimeout(tick, Math.max(1, step) * 1000);
    };
    setTimeout(tick, (Math.ceil((end - Date.now()) / 1000) > 120 && QR_SECONDS > 600 ? 60 : COUNTDOWN_STEP) * 1000);
}

// Stops every countdown of an order and deletes its QR message(s).
function finishQr(orderId) {
    const set = liveQr.get(orderId);
    if (!set) return;
    liveQr.delete(orderId);
    for (const st of set) qrDelete(st);
}

// Pay-check shared by the automatic checks and the button. Only the call that flips AWAITING -> PAID issues the link.
async function settle(telegram, o, priority) {
    const c = await bakong.checkPaid(o.md5, Number(o.amount), priority);
    if (c.state !== 'PAID') return c;
    const u = await pool.query("UPDATE bot_orders SET status='PAID', paid_at=NOW() WHERE id=$1 AND status='AWAITING' RETURNING *", [o.id]);
    if (!u.rows.length) return { state: 'ALREADY' };
    finishQr(o.id); // stop the countdown and delete the QR message (not awaited)
    await issueLink(telegram, u.rows[0]);
    return c;
}

async function issueLink(telegram, o) {
    const p = PRODUCTS[o.product_id];
    try {
        if (!p || !p.channelId) throw new Error('missing channel id for ' + o.product_id);
        const link = await telegram.createChatInviteLink(p.channelId, {
            name: `order ${o.id}`.slice(0, 32),
            creates_join_request: true, // buyer taps it, then the bot approves after checking his user id
            expire_date: Math.floor(Date.now() / 1000) + 24 * 3600
        });
        await pool.query('UPDATE bot_orders SET invite_link=$1 WHERE id=$2', [link.invite_link, o.id]);
        await telegram.sendMessage(o.tg_user_id, '✅ ទទួលបានការបង់ប្រាក់ហើយ!\n\nចុចតំណខាងក្រោមដើម្បីស្នើសុំចូល (តំណនេះប្រើបានសម្រាប់គណនីអ្នកតែម្នាក់)៖\n' + link.invite_link);
    } catch (e) {
        console.error('issueLink failed:', e.message);
        await telegram.sendMessage(o.tg_user_id, '✅ ទទួលបានការបង់ប្រាក់ហើយ ប៉ុន្តែបង្កើតតំណមិនបាន។ សូមចុចប៊ូតុង "ខ្ញុំបានបង់ប្រាក់រួចរាល់ហើយ" ម្តងទៀត ឬទាក់ទងអ្នកគ្រប់គ្រង។').catch(() => {});
    }
}

const scheduled = new Set(); // order ids whose automatic checks are already queued (no double Bakong calls)
function scheduleChecks(telegram, o) {
    if (scheduled.has(o.id)) return;
    scheduled.add(o.id);
    const age = Date.now() - new Date(o.created_at).getTime();
    for (const s of AUTO_CHECKS_SEC) {
        const life = new Date(o.expires_at) - new Date(o.created_at);
        setTimeout(() => autoCheck(telegram, o.id), Math.max(0, Math.min(s * 1000, life - 10000) - age)); // never later than 10 s before expiry
    }
    setTimeout(() => scheduled.delete(o.id), Math.max(0, QR_SECONDS * 1000 - age) + 1000);
}

async function autoCheck(telegram, id) {
    try {
        const r = await pool.query("SELECT * FROM bot_orders WHERE id=$1 AND status='AWAITING'", [id]);
        if (!r.rows.length) return;
        const c = await settle(telegram, r.rows[0], 'auto');
        if (c.state !== 'UNPAID' && c.state !== 'ALREADY') console.error('auto check:', c.state, c.detail || '');
    } catch (e) { console.error('autoCheck error:', e.message); }
}

// Long work runs in the background: Telegraf waits for a handler to finish before it asks Telegram for new updates,
// so awaiting a slow upload inside the handler would delay every other user too.
function ppDay() { return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10); } // today in Phnom Penh
async function falseClaims(uid) {
    if (!MAX_FALSE_CLAIMS || BYPASS_IDS.includes(String(uid))) return 0;
    const r = await pool.query('SELECT n FROM bot_claims WHERE tg_user_id=$1 AND day=$2', [uid, ppDay()]);
    return r.rows.length ? r.rows[0].n : 0;
}
async function addFalseClaim(uid) {
    const r = await pool.query('INSERT INTO bot_claims (tg_user_id, day, n) VALUES ($1,$2,1) ON CONFLICT (tg_user_id, day) DO UPDATE SET n = bot_claims.n + 1 RETURNING n', [uid, ppDay()]);
    return r.rows[0].n;
}
const BYPASS_IDS = (process.env.BYPASS_IDS || '').split(',').map(x => x.trim()).filter(Boolean); // optional: your own id(s) so you can test buying while being in the group
// Is this user already inside the product's group/channel? (the bot must be admin there)
async function isMember(telegram, channelId, uid) {
    if (!channelId || BYPASS_IDS.includes(String(uid))) return false;
    try {
        const m = await telegram.getChatMember(channelId, uid);
        return ['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.is_member === true);
    } catch (e) {
        if (!/user not found|participant/i.test(String(e.message))) console.error('getChatMember:', e.message);
        return false; // not in the group (or cannot tell): let the purchase continue
    }
}
// When Bakong calls are used up (or Bakong blocked us) no NEW QR is made: the buyer is sent to the admin instead.
// Set ADMIN_CONTACT in Railway (e.g. @youradmin) to show the admin's username in the message. Back to normal automatically after the daily reset (00:00 Phnom Penh).
const ADMIN_CONTACT = (process.env.ADMIN_CONTACT || '@FinnDigital1').trim();
const QUOTA_TEXT = '⚙️ ប្រព័ន្ធកំពុងធ្វើការ Update ។ សូមអធ្យាស្រ័យបងសុំឆាតទៅកាន់ Admin ដើម្បីទិញជំនួសវិញ 🙏🏻' + (ADMIN_CONTACT ? '\n' + ADMIN_CONTACT : '');
// The real expiry written inside a KHQR (tag 99, sub-tag 01, in ms). Paylink chooses its own (15 min), whatever QR_SECONDS says.
function qrExpiry(qr) {
    const read = (str) => {
        const out = {};
        for (let i = 0; i + 4 <= str.length;) {
            const len = Number(str.slice(i + 2, i + 4));
            if (!Number.isInteger(len)) break;
            out[str.slice(i, i + 2)] = str.slice(i + 4, i + 4 + len);
            i += 4 + len;
        }
        return out;
    };
    const top = read(String(qr || ''));
    return top['99'] ? Number(read(top['99'])['01']) || 0 : 0;
}
const buying = new Set(); // users whose QR is being made right now (ignores double taps)

async function buyFlow(telegram, chatId, uid, pid) {
    // gate first: covers the inline button, the keyboard button and buttons in old messages
    if (!(await inDonePaid(telegram, uid))) return; // not a member: no reply
    telegram.sendChatAction(chatId, 'upload_photo').catch(() => {}); // "sending photo..." feedback, members only
    const p = PRODUCTS[pid];
    // one query for "already paid" + "still-valid QR", and the next order id, in parallel
    const [member, ex, seq, exp, claims] = await Promise.all([
        isMember(telegram, p.channelId, uid),
        pool.query("SELECT * FROM bot_orders WHERE tg_user_id=$1 AND product_id=$2 AND ((status='PAID' AND invite_link IS NOT NULL) OR (status='AWAITING' AND expires_at > NOW())) ORDER BY id DESC", [uid, pid]),
        pool.query("SELECT nextval(pg_get_serial_sequence('bot_orders','id')) AS id"),
        pool.query("SELECT COUNT(*)::int AS n FROM bot_orders WHERE tg_user_id=$1 AND status IN ('AWAITING','EXPIRED') AND expires_at < NOW() AND created_at >= (date_trunc('day', NOW() AT TIME ZONE 'Asia/Phnom_Penh') AT TIME ZONE 'Asia/Phnom_Penh')", [uid]),
        falseClaims(uid)
    ]);
    if (member) return telegram.sendMessage(chatId, '🎉 បងជាសមាជិករួចរាល់ហើយ !');
    const paid = ex.rows.find(r => r.status === 'PAID');
    if (paid) {
        // The link lives 24 h. If it is older than 23 h, make a fresh one (the buyer already paid), otherwise resend the same one.
        if (Date.now() - new Date(paid.paid_at).getTime() > 23 * 3600 * 1000) return issueLink(telegram, paid);
        return telegram.sendMessage(chatId, 'អ្នកបានបង់រួចហើយ។ ចុចតំណនេះដើម្បីស្នើសុំចូល៖\n' + paid.invite_link);
    }

    // reuse a still-valid unpaid QR instead of making a new one on every tap (but not one made with an old price)
    let o = ex.rows.find(r => r.status === 'AWAITING' && Number(r.amount) === Number(p.price) && (qrExpiry(r.qr) || Infinity) > Date.now() + 60000); // never show a dead QR again
    if (MAX_FALSE_CLAIMS > 0 && claims >= MAX_FALSE_CLAIMS) return telegram.sendMessage(chatId, BLOCK_TEXT);
    if (!o && MAX_EXPIRED_QR > 0 && exp.rows[0].n >= MAX_EXPIRED_QR && !BYPASS_IDS.includes(String(uid))) {
        return telegram.sendMessage(chatId, `⛔ បងបានបង្កើត QR ${MAX_EXPIRED_QR} ដងហើយ តែមិនទាន់បានបង់ប្រាក់។\nសូមរង់ចាំដល់ថ្ងៃស្អែក ទើបអាចបង្កើត QR ថ្មីបាន។`);
    }
    if (!o && bakong.degraded()) return telegram.sendMessage(chatId, QUOTA_TEXT); // quota used up: no new QR until it resets
    if (!o) {
        const id = Number(seq.rows[0].id);
        let expiresAt = Date.now() + QR_SECONDS * 1000;
        let k;
        try { k = await bakong.createKhqr({ amount: p.price, billNumber: `B${id}`, expiresAt }); }
        catch (e) { console.error('create QR failed:', e.message); return telegram.sendMessage(chatId, 'បង្កើត QR មិនបាន សូមព្យាយាមម្តងទៀត។'); }
        expiresAt = qrExpiry(k.qr) || expiresAt; // countdown follows the QR itself
        o = (await pool.query(
            'INSERT INTO bot_orders (id, tg_user_id, product_id, amount, qr, md5, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
            [id, uid, pid, p.price, k.qr, k.md5, new Date(expiresAt)]
        )).rows[0];
    }
    // Same still-valid QR asked for again: the old QR message(s) of this order are removed once the new one is sent (never two QR cards in the chat).
    const oldStates = [...(liveQr.get(o.id) || [])];
    const oldMsgId = o.msg_id ? Number(o.msg_id) : null, oldMsgChat = o.msg_chat ? Number(o.msg_chat) : null;
    const msg = await sendQr(telegram, chatId, o);
    pool.query('UPDATE bot_orders SET msg_chat=$1, msg_id=$2 WHERE id=$3', [msg.chatId, msg.messageId, o.id]).catch(e => console.error('save msg id:', e.message));
    startCountdown(telegram, o, msg);
    scheduleChecks(telegram, o);
    const live = liveQr.get(o.id);
    for (const st of oldStates) { if (live) live.delete(st); qrDelete(st); } // stops its countdown and deletes the message
    for (const r of ex.rows) if (r.status === 'AWAITING' && r.id !== o.id) finishQr(r.id); // QR made with an older price: its card goes too
    if (oldMsgId && oldMsgChat && !oldStates.some(st => st.msg.messageId === oldMsgId)) {
        telegram.deleteMessage(oldMsgChat, oldMsgId).catch(() => {}); // message not tracked in memory (e.g. after a restart)
    }
}

const startBuy = async (ctx, pid) => {
    if (ctx.callbackQuery) ctx.answerCbQuery().catch(() => {});
    if (!PRODUCTS[pid]) return;
    if (!bakong.isEnabled()) return ctx.reply('ប្រព័ន្ធបង់ប្រាក់មិនទាន់ដំណើរការ។');
    const uid = ctx.from.id, chatId = ctx.chat.id, telegram = ctx.telegram;
    if (buying.has(uid)) return;
    buying.add(uid);
    buyFlow(telegram, chatId, uid, pid)
        .catch(async (e) => {
            console.error('buy error:', e.stack || e.message);
            await telegram.sendMessage(chatId, '⚠️ មានបញ្ហាបច្ចេកទេស សូមព្យាយាមម្តងទៀត' + (DEBUG ? `\n${String(e.message).slice(0, 200)}` : '')).catch(() => {});
        })
        .finally(() => buying.delete(uid));
};
bot.action(/^buy:(\w+)$/, guard(ctx => startBuy(ctx, ctx.match[1]))); // buttons in old messages keep working
// Press on the keyboard button. Matched by title, so a keyboard still showing an old price works too.
bot.on('text', (ctx, next) => {
    const hit = ctx.chat.type === 'private' && Object.entries(PRODUCTS).find(([, p]) => ctx.message.text.startsWith(p.title + ' តម្លៃ '));
    return hit ? guard(c => startBuy(c, hit[0]))(ctx) : next();
});

// ---------- Button: "I have paid" ----------
bot.action(/^chk:(\d+)$/, guard(async (ctx) => {
    const id = Number(ctx.match[1]);
    const r = await pool.query('SELECT * FROM bot_orders WHERE id=$1 AND tg_user_id=$2', [id, ctx.from.id]);
    if (!r.rows.length) return ctx.answerCbQuery('រកមិនឃើញការបញ្ជាទិញ');
    const o = r.rows[0];

    if (o.status === 'JOINED') return ctx.answerCbQuery('អ្នកបានចូលរួចហើយ ✅', { show_alert: true });
    if (o.status === 'PAID') { await ctx.answerCbQuery(); return o.invite_link ? ctx.reply('តំណរបស់អ្នក៖\n' + o.invite_link) : issueLink(ctx.telegram, o); }
    if (o.status === 'EXPIRED') return ctx.answerCbQuery('QR នេះផុតកំណត់ហើយ សូមចុច /start ដើម្បីទិញម្តងទៀត', { show_alert: true });

    if (MAX_FALSE_CLAIMS > 0 && await falseClaims(ctx.from.id) >= MAX_FALSE_CLAIMS) return ctx.answerCbQuery(BLOCK_TEXT, { show_alert: true }); // blocked: no Bakong call is spent

    const now = Date.now();
    if (now - (lastCheck.get(id) || 0) < CHECK_COOLDOWN_MS) return ctx.answerCbQuery('សូមរង់ចាំ 10 វិនាទីមុនពេលពិនិត្យម្តងទៀត');
    lastCheck.set(id, now);

    const c = await settle(ctx.telegram, o, 'manual');

    if (c.state === 'PAID') {
        await ctx.answerCbQuery('✅ ទទួលបានការបង់ប្រាក់ហើយ');
        return ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    }
    if (c.state === 'ALREADY') return ctx.answerCbQuery();
    if (c.state === 'UNPAID') {
        if (MAX_FALSE_CLAIMS > 0 && !BYPASS_IDS.includes(String(ctx.from.id))) {
            const n = await addFalseClaim(ctx.from.id);
            if (n >= MAX_FALSE_CLAIMS) return ctx.answerCbQuery(BLOCK_TEXT, { show_alert: true });
        }
        if (new Date(o.expires_at) <= now) {
            await pool.query("UPDATE bot_orders SET status='EXPIRED' WHERE id=$1 AND status='AWAITING'", [id]);
            return ctx.answerCbQuery('មិនឃើញការបង់ប្រាក់ ហើយ QR ផុតកំណត់ហើយ សូមចុច /start ដើម្បីទិញម្តងទៀត', { show_alert: true });
        }
        return ctx.answerCbQuery('មិនទាន់ឃើញការបង់ប្រាក់ទេ សូមរង់ចាំបន្តិចរួចចុចម្តងទៀត', { show_alert: true });
    }
    // QUOTA / ERROR: the real answer is unknown, never treat it as "unpaid" and never expire the order.
    console.error('Bakong check:', c.state, c.detail || '');
    return ctx.answerCbQuery('ប្រព័ន្ធពិនិត្យមិនទាន់បាន សូមព្យាយាមម្តងទៀតក្រោយមួយភ្លែត', { show_alert: true });
}));

// ---------- Join request: verify buyer id, approve, revoke link ----------
bot.on('chat_join_request', async (ctx) => {
    const req = ctx.chatJoinRequest;
    const link = req.invite_link && req.invite_link.invite_link;
    if (!link) return; // not one of our links: leave it for the admins
    // Not only PAID: after the buyer joined the link is kept alive (until its 24 h expiry) so that strangers who get it from the buyer are caught and told to buy.
    const r = await pool.query("SELECT * FROM bot_orders WHERE invite_link=$1 AND status IN ('PAID','JOINED')", [link]);
    if (!r.rows.length) return; // not one of our orders

    const o = r.rows[0];
    if (Number(o.tg_user_id) !== Number(req.from.id)) {
        // Someone else got the link: refuse him, keep the link alive for the real buyer.
        try { await ctx.telegram.declineChatJoinRequest(req.chat.id, req.from.id); } catch (e) { console.error('decline:', e.message); }
        // user_chat_id lets the bot write to the requester for a few minutes even if he never opened the bot
        const bu = ctx.botInfo && ctx.botInfo.username;
        await ctx.telegram.sendMessage(req.user_chat_id || req.from.id,
            '❌ គណនីនេះមិនមែនជាគណនីដែលបានទិញលីងនេះទេ។\nលីងនេះប្រើបានតែសម្រាប់គណនីដែលបានបង់ប្រាក់ប៉ុណ្ណោះ។' + (bu ? `\n\nបើចង់ចូល សូមទិញដោយគណនីនេះ៖ https://t.me/${bu}` : '')
        ).catch(e => console.error('notify declined:', e.message));
        return; // the link is NOT revoked: it stays valid for the real buyer
    }
    try {
        await ctx.telegram.approveChatJoinRequest(req.chat.id, req.from.id);
        await pool.query("UPDATE bot_orders SET status='JOINED', joined_at=COALESCE(joined_at, NOW()) WHERE id=$1", [o.id]);
        // the link is intentionally NOT revoked (see above); it dies by itself after 24 h
        try { await ctx.telegram.sendMessage(req.from.id, '🎉 បងជាសមាជិករួចរាល់ហើយ !'); } catch (e) { /* user has not opened the bot */ }
        await autoclean.schedule(req.from.id).catch(e => console.error('autoclean schedule:', e.message));
    } catch (e) {
        console.error('approve failed:', e.message);
    }
});

// Orders whose QR time ran out and that were never paid (only after a final check is done by the buyer; this just tidies old rows).
setInterval(() => pool.query("UPDATE bot_orders SET status='EXPIRED' WHERE status='AWAITING' AND expires_at < NOW() - interval '1 day'").catch(() => {}), 60 * 60 * 1000).unref();

// After a restart/deploy: QR messages still in chats lost their timers. Valid ones get their countdown back, the rest are deleted.
async function recoverQrs() {
    const r = await pool.query('SELECT * FROM bot_orders WHERE msg_id IS NOT NULL');
    for (const o of r.rows) {
        const msg = { chatId: Number(o.msg_chat), messageId: Number(o.msg_id) };
        if (o.status === 'AWAITING' && new Date(o.expires_at) > Date.now()) {
            startCountdown(bot.telegram, o, msg);
            scheduleChecks(bot.telegram, o);
        } else { // expired or already paid: remove the leftover QR
            await bot.telegram.deleteMessage(msg.chatId, msg.messageId).catch(() => {});
            await pool.query('UPDATE bot_orders SET msg_id=NULL WHERE id=$1 AND msg_id=$2', [o.id, o.msg_id]).catch(() => {});
        }
    }
    if (r.rows.length) console.log(`recovered ${r.rows.length} QR message(s)`);
}

bot.catch((err) => console.error('bot error:', err.message));

(async () => {
    if (!GATE_CHANNEL_ID) { console.error('DONE_PAID_CHANNEL_ID is not set'); process.exit(1); }
    try {
        const me = await bot.telegram.getMe();
        const m = await bot.telegram.getChatMember(GATE_CHANNEL_ID, me.id);
        if (m.status !== 'administrator') console.error('WARNING: the bot is not admin in the Done Paid channel; buyers will be refused');
    } catch (e) { console.error('WARNING: cannot read the Done Paid channel (check the id, add the bot as admin):', e.message); }
    await initDb();
    await autoclean.init();
    await admin.init({ pool, PRODUCTS, defaults: { welcome: WELCOME, qrHelp: QR_HELP } });
    await recoverQrs().catch(e => console.error('recoverQrs:', e.message));
    try { renderKhqrCard({ qr: 'warmup', name: 'warmup', amount: 1, currency: 'USD' }); require('bakong-khqr'); } catch (e) { console.error('warm-up:', e.message); } // first real QR no longer pays the loading cost
    require('./web').start(); // /qr page + /api/qr/generate (free KHQR generator on the website)
    await bot.launch({ allowedUpdates: ['message', 'callback_query', 'chat_join_request'] });
    console.log('Bakong sales bot started');
})();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
