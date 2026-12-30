// Admin panel inside the bot. Only users listed in ADMIN_IDS (comma separated Telegram user ids) can use it.
//   /admin  -> menu: change price, edit texts, manage /start buttons, send messages to customers, stats
//   /id     -> anyone can see his own Telegram id (use it to fill ADMIN_IDS)
// Settings are saved in the database, so changes survive restarts and need no code edit.

const { Markup } = require('telegraf');
const bakong = require('./bakong');

const ADMIN_IDS = (process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
const isAdmin = (uid) => ADMIN_IDS.includes(String(uid));

// Live settings used by bot.js (mutated by the admin panel).
const S = { welcome: '', qrHelp: '', buttons: [] }; // buttons: [{ text, url }] shown under the product button on /start

let pool, PRODUCTS, DEFAULTS;
const state = new Map(); // admin id -> { step, ...data }   (what the admin is typing next)

async function saveSetting(key, value) {
    await pool.query('INSERT INTO bot_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2', [key, JSON.stringify(value)]);
}

async function init(opts) {
    pool = opts.pool; PRODUCTS = opts.PRODUCTS; DEFAULTS = opts.defaults;
    await pool.query('CREATE TABLE IF NOT EXISTS bot_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL)');
    await pool.query('CREATE TABLE IF NOT EXISTS bot_users (tg_user_id BIGINT PRIMARY KEY, first_seen TIMESTAMPTZ DEFAULT NOW(), blocked BOOLEAN NOT NULL DEFAULT FALSE)');
    const saved = {};
    for (const r of (await pool.query('SELECT key, value FROM bot_settings')).rows) saved[r.key] = r.value;
    S.welcome = saved.welcome || DEFAULTS.welcome;
    S.qrHelp = saved.qrHelp || DEFAULTS.qrHelp;
    S.buttons = Array.isArray(saved.buttons) ? saved.buttons : [];
    for (const [id, p] of Object.entries(PRODUCTS)) {
        const o = saved['product:' + id];
        if (o && o.price > 0) p.price = Number(o.price);
        if (o && o.title) p.title = o.title;
    }
    if (!ADMIN_IDS.length) console.log('ADMIN_IDS is empty: the admin panel is disabled. Send /id to the bot to get your id.');
}

// ---------- helpers ----------
const mainMenu = () => Markup.inlineKeyboard([
    [Markup.button.callback('💵 ប្តូរតម្លៃ', 'adm:price')],
    [Markup.button.callback('✏️ កែ Text', 'adm:text')],
    [Markup.button.callback('🔘 ប៊ូតុងក្នុងម៉ឺនុយ', 'adm:btn')],
    [Markup.button.callback('📢 ផ្ញើសារទៅ Customer', 'adm:send')],
    [Markup.button.callback('📊 ស្ថិតិ', 'adm:stats')]
]);
const backRow = [Markup.button.callback('⬅️ ត្រឡប់ក្រោយ', 'adm:menu')];
const cancelKb = Markup.inlineKeyboard([[Markup.button.callback('❌ បោះបង់', 'adm:menu')]]);

function parseButtons(text) { // lines like  "ឈ្មោះប៊ូតុង | https://..."
    const out = [];
    for (const line of String(text).split('\n')) {
        const t = line.trim(); if (!t) continue;
        const i = t.lastIndexOf('|');
        if (i < 1) return null;
        const label = t.slice(0, i).trim(), url = t.slice(i + 1).trim();
        if (!label || !/^(https?:\/\/|tg:\/\/)\S+$/i.test(url)) return null;
        out.push({ text: label.slice(0, 60), url });
    }
    return out;
}
const urlRows = (btns) => (btns || []).map(b => [Markup.button.url(b.text, b.url)]);

// Sends one message (text or photo) to a chat.
function sendOne(telegram, chatId, d) {
    const extra = { reply_markup: { inline_keyboard: urlRows(d.buttons) } };
    if (d.photo) return telegram.sendPhoto(chatId, d.photo, { caption: d.text || undefined, ...extra });
    return telegram.sendMessage(chatId, d.text, extra);
}

async function broadcast(telegram, adminChat, d) {
    const ids = d.to === 'all'
        ? (await pool.query('SELECT tg_user_id FROM bot_users WHERE blocked=FALSE')).rows.map(r => Number(r.tg_user_id))
        : [Number(d.to)];
    let ok = 0, fail = 0;
    const status = await telegram.sendMessage(adminChat, `📤 កំពុងផ្ញើ... 0/${ids.length}`);
    for (let i = 0; i < ids.length; i++) {
        try { await sendOne(telegram, ids[i], d); ok++; }
        catch (e) {
            fail++;
            const wait = e.response && e.response.parameters && e.response.parameters.retry_after;
            if (wait) { await new Promise(r => setTimeout(r, wait * 1000 + 500)); i--; fail--; continue; } // flood limit: wait and retry the same user
            if (/blocked|deactivated|chat not found/i.test(String(e.message))) pool.query('UPDATE bot_users SET blocked=TRUE WHERE tg_user_id=$1', [ids[i]]).catch(() => {});
            else console.error('broadcast:', ids[i], e.message);
        }
        if ((i + 1) % 20 === 0) telegram.editMessageText(adminChat, status.message_id, undefined, `📤 កំពុងផ្ញើ... ${i + 1}/${ids.length}`).catch(() => {});
        await new Promise(r => setTimeout(r, 50)); // ~20 messages per second, under Telegram's limit
    }
    await telegram.editMessageText(adminChat, status.message_id, undefined, `✅ ផ្ញើរួចរាល់\nជោគជ័យ: ${ok}\nបរាជ័យ (block បូត): ${fail}`).catch(() => {});
}

// ---------- register ----------
function register(bot, guard) {
    bot.command('id', (ctx) => ctx.chat.type === 'private' ? ctx.reply(`Telegram ID របស់អ្នក: ${ctx.from.id}`) : null);

    // remember everybody who talks to the bot privately (for "send to all")
    const seen = new Set();
    bot.use(async (ctx, next) => {
        const u = ctx.from;
        if (u && ctx.chat && ctx.chat.type === 'private' && !u.is_bot && !seen.has(u.id)) {
            seen.add(u.id);
            pool.query('INSERT INTO bot_users (tg_user_id) VALUES ($1) ON CONFLICT (tg_user_id) DO UPDATE SET blocked=FALSE', [u.id]).catch(e => { seen.delete(u.id); console.error('track user:', e.message); });
        }
        return next();
    });

    const adminOnly = (fn) => guard(async (ctx) => {
        if (!ctx.from || !isAdmin(ctx.from.id)) { if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {}); return; }
        return fn(ctx);
    });
    const show = async (ctx, text, kb) => { // edit the menu message if possible, otherwise send a new one
        if (ctx.callbackQuery) { try { return await ctx.editMessageText(text, kb); } catch (e) { if (/not modified/i.test(String(e.message))) return; } }
        return ctx.reply(text, kb);
    };

    bot.command('admin', adminOnly(async (ctx) => {
        if (ctx.chat.type !== 'private') return;
        state.delete(ctx.from.id);
        let txt = '';
        try { txt = await statsText(); } catch (e) { console.error('admin stats:', e.message); }
        await ctx.reply('🛠 ផ្ទាំង Admin' + (txt ? '\n\n' + txt : ''), mainMenu());
    }));

    bot.action('adm:menu', adminOnly(async (ctx) => {
        state.delete(ctx.from.id);
        await ctx.answerCbQuery().catch(() => {});
        await show(ctx, '🛠 ផ្ទាំង Admin', mainMenu());
    }));

    // --- price ---
    bot.action('adm:price', adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const rows = Object.entries(PRODUCTS).map(([id, p]) => [Markup.button.callback(`${p.title} — ${p.price}$`, `adm:price:${id}`)]);
        await show(ctx, 'ជ្រើសផលិតផលដែលចង់ប្តូរតម្លៃ៖', Markup.inlineKeyboard([...rows, backRow]));
    }));
    bot.action(/^adm:price:(\w+)$/, adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const id = ctx.match[1]; if (!PRODUCTS[id]) return;
        state.set(ctx.from.id, { step: 'price', id });
        await show(ctx, `តម្លៃបច្ចុប្បន្ន: ${PRODUCTS[id].price}$\n\nសូមផ្ញើតម្លៃថ្មី (ជាលេខ ឧ. 3 ឬ 2.5)៖`, cancelKb);
    }));

    // --- texts ---
    bot.action('adm:text', adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        state.delete(ctx.from.id);
        const rows = [
            [Markup.button.callback('👋 សារស្វាគមន៍ (/start)', 'adm:t:welcome')],
            [Markup.button.callback('🧾 អត្ថបទក្នុង QR', 'adm:t:qrHelp')],
            ...Object.entries(PRODUCTS).map(([id, p]) => [Markup.button.callback(`🏷 ឈ្មោះ: ${p.title}`.slice(0, 60), `adm:t:title:${id}`)]),
            backRow
        ];
        await show(ctx, 'ជ្រើស Text ដែលចង់កែ៖', Markup.inlineKeyboard(rows));
    }));
    bot.action(/^adm:t:(welcome|qrHelp)$/, adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const key = ctx.match[1];
        state.set(ctx.from.id, { step: 'text', key });
        await show(ctx, `Text បច្ចុប្បន្ន៖\n\n${S[key]}\n\n───────\nសូមផ្ញើ Text ថ្មី៖`, Markup.inlineKeyboard([
            [Markup.button.callback('↩️ ត្រឡប់ទៅលំនាំដើម', `adm:reset:${key}`)], [Markup.button.callback('❌ បោះបង់', 'adm:menu')]]));
    }));
    bot.action(/^adm:t:title:(\w+)$/, adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const id = ctx.match[1]; if (!PRODUCTS[id]) return;
        state.set(ctx.from.id, { step: 'title', id });
        await show(ctx, `ឈ្មោះបច្ចុប្បន្ន៖\n${PRODUCTS[id].title}\n\nសូមផ្ញើឈ្មោះថ្មី៖`, cancelKb);
    }));
    bot.action(/^adm:reset:(welcome|qrHelp)$/, adminOnly(async (ctx) => {
        const key = ctx.match[1];
        S[key] = DEFAULTS[key];
        await pool.query('DELETE FROM bot_settings WHERE key=$1', [key]);
        state.delete(ctx.from.id);
        await ctx.answerCbQuery('បានត្រឡប់ទៅលំនាំដើម').catch(() => {});
        await show(ctx, '🛠 ផ្ទាំង Admin', mainMenu());
    }));

    // --- /start buttons ---
    const btnMenu = async (ctx) => {
        const list = S.buttons.length ? S.buttons.map((b, i) => `${i + 1}. ${b.text} → ${b.url}`).join('\n') : '(មិនទាន់មាន)';
        const rows = [
            [Markup.button.callback('➕ បន្ថែមប៊ូតុង', 'adm:b:add')],
            ...S.buttons.map((b, i) => [Markup.button.callback(`🗑 លុប: ${b.text}`.slice(0, 60), `adm:b:del:${i}`)]),
            backRow
        ];
        await show(ctx, `ប៊ូតុង (លីង) ដែលបង្ហាញក្រោមម៉ឺនុយ /start៖\n\n${list}`, Markup.inlineKeyboard(rows));
    };
    bot.action('adm:btn', adminOnly(async (ctx) => { state.delete(ctx.from.id); await ctx.answerCbQuery().catch(() => {}); await btnMenu(ctx); }));
    bot.action('adm:b:add', adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        state.set(ctx.from.id, { step: 'btnadd' });
        await show(ctx, 'សូមផ្ញើប៊ូតុងជាទម្រង់៖\nឈ្មោះប៊ូតុង | https://លីង\n\nអាចផ្ញើច្រើនប៊ូតុង ម្នាក់មួយបន្ទាត់។', cancelKb);
    }));
    bot.action(/^adm:b:del:(\d+)$/, adminOnly(async (ctx) => {
        S.buttons.splice(Number(ctx.match[1]), 1);
        await saveSetting('buttons', S.buttons);
        await ctx.answerCbQuery('បានលុប').catch(() => {});
        await btnMenu(ctx);
    }));

    // --- send message to customers ---
    bot.action('adm:send', adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        state.delete(ctx.from.id);
        const n = (await pool.query('SELECT COUNT(*)::int AS n FROM bot_users WHERE blocked=FALSE')).rows[0].n;
        await show(ctx, `ផ្ញើសារទៅអ្នកណា?`, Markup.inlineKeyboard([
            [Markup.button.callback(`👥 Customer ទាំងអស់ (${n})`, 'adm:s:all')],
            [Markup.button.callback('👤 Customer ម្នាក់ (តាម ID)', 'adm:s:one')],
            backRow
        ]));
    }));
    bot.action('adm:s:all', adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        state.set(ctx.from.id, { step: 'compose', to: 'all' });
        await show(ctx, 'សូមផ្ញើសារដែលចង់ផ្ញើ (អត្ថបទ ឬរូបភាពជាមួយ caption)៖', cancelKb);
    }));
    bot.action('adm:s:one', adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        state.set(ctx.from.id, { step: 'sendid' });
        await show(ctx, 'សូមផ្ញើ Telegram ID របស់ customer (ជាលេខ)៖', cancelKb);
    }));
    bot.action('adm:s:nobtn', adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const st = state.get(ctx.from.id); if (!st || st.step !== 'btns') return;
        await preview(ctx, st);
    }));
    bot.action('adm:s:go', adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const st = state.get(ctx.from.id); if (!st || st.step !== 'confirm') return;
        state.delete(ctx.from.id);
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
        broadcast(ctx.telegram, ctx.chat.id, st).catch(e => console.error('broadcast error:', e.message)); // background: the bot stays responsive
    }));

    async function preview(ctx, st) {
        st.step = 'confirm';
        const who = st.to === 'all' ? 'Customer ទាំងអស់' : `ID ${st.to}`;
        await ctx.reply('👀 ឧទាហរណ៍សារ (បែបនេះដែល customer នឹងឃើញ)៖');
        try { await sendOne(ctx.telegram, ctx.chat.id, st); }
        catch (e) { state.delete(ctx.from.id); return ctx.reply('⚠️ សារមិនត្រឹមត្រូវ៖ ' + e.message, mainMenu()); }
        await ctx.reply(`ផ្ញើទៅ៖ ${who}\nបញ្ជាក់ការផ្ញើ?`, Markup.inlineKeyboard([
            [Markup.button.callback('✅ ផ្ញើឥឡូវ', 'adm:s:go')], [Markup.button.callback('❌ បោះបង់', 'adm:menu')]]));
    }

    // --- stats (shown under /admin and by the stats button) ---
    async function statsText() {
        const day0 = "(date_trunc('day', NOW() AT TIME ZONE 'Asia/Phnom_Penh') AT TIME ZONE 'Asia/Phnom_Penh')"; // start of today, Phnom Penh time
        const PAID = "status IN ('PAID','JOINED')";
        const [u, o] = await Promise.all([
            pool.query(`SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE blocked)::int AS b,
                COUNT(*) FILTER (WHERE first_seen >= ${day0})::int AS new_today FROM bot_users`),
            pool.query(`SELECT
                COUNT(*)::int AS qr_total,
                COUNT(DISTINCT tg_user_id)::int AS qr_users,
                COUNT(*) FILTER (WHERE created_at >= ${day0})::int AS qr_today,
                COUNT(DISTINCT tg_user_id) FILTER (WHERE created_at >= ${day0})::int AS qr_users_today,
                COUNT(*) FILTER (WHERE ${PAID})::int AS paid,
                COUNT(*) FILTER (WHERE ${PAID} AND paid_at >= ${day0})::int AS paid_today,
                COUNT(*) FILTER (WHERE status='AWAITING' AND expires_at > NOW())::int AS waiting,
                COUNT(*) FILTER (WHERE status IN ('AWAITING','EXPIRED') AND expires_at <= NOW())::int AS unpaid_expired,
                COUNT(*) FILTER (WHERE joined_at >= ${day0})::int AS joined_today,
                COUNT(*) FILTER (WHERE status='JOINED')::int AS joined_total,
                COALESCE(SUM(amount) FILTER (WHERE ${PAID}),0)::float AS total,
                COALESCE(SUM(amount) FILTER (WHERE ${PAID} AND paid_at >= ${day0}),0)::float AS total_today
                FROM bot_orders`)
        ]);
        const a = o.rows[0], rate = a.qr_total ? Math.round(a.paid / a.qr_total * 100) : 0;
        const q = bakong.status(), left = Math.max(0, q.limit - q.used), autoLeft = Math.max(0, q.limit - q.reserve - q.used);
        const qState = q.blocked ? '⛔ ត្រូវបាន block ដោយ Bakong (ព្យាយាមម្តងទៀតស្វ័យប្រវត្តិ)' : (autoLeft <= 0 ? '⚠️ អស់កូតា → bot ឈប់បង្កើត QR ថ្មី' : '✅ ដំណើរការធម្មតា');
        return `🔑 កូតា Bakong ថ្ងៃនេះ\n• ប្រើ: ${q.used}/${q.limit} (នៅសល់ ${left}, បម្រុង ${q.reserve})\n• ស្ថានភាព: ${qState}\n• Reset: ម៉ោង 00:00 (ភ្នំពេញ)\n\n` +
            `🧾 QR ដែលបានបង្កើត\n• សរុប: ${a.qr_total} QR (${a.qr_users} នាក់)\n• ថ្ងៃនេះ: ${a.qr_today} QR (${a.qr_users_today} នាក់)\n\n` +
            `💰 បង់ប្រាក់\n• បានបង់សរុប: ${a.paid} (${rate}% នៃ QR)\n• បានបង់ថ្ងៃនេះ: ${a.paid_today}\n• មិនទាន់បង់ (កំពុងរង់ចាំ): ${a.waiting}\n• មិនបានបង់ (QR ផុតកំណត់): ${a.unpaid_expired}\n\n` +
            `💵 ចំណូលទិញតាម Bot\n• សរុប: $${a.total.toFixed(2)}\n• ថ្ងៃនេះ: $${a.total_today.toFixed(2)}\n\n` +
            `👥 អ្នកចូល\n• ចូលក្រុមថ្ងៃនេះ: ${a.joined_today} (សរុប ${a.joined_total}; រាប់ពីពេលដំឡើងកំណែនេះ)\n• អ្នកប្រើបូតថ្មីថ្ងៃនេះ: ${u.rows[0].new_today}\n• អ្នកប្រើបូតសរុប: ${u.rows[0].n} (block បូត: ${u.rows[0].b})`;
    }
    bot.action('adm:stats', adminOnly(async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        await show(ctx, '📊 ស្ថិតិ\n\n' + await statsText(), Markup.inlineKeyboard([[Markup.button.callback('🔄 Refresh', 'adm:stats')], backRow]));
    }));

    // --- the admin's next typed message (text / photo) ---
    bot.on(['text', 'photo'], async (ctx, next) => {
        const uid = ctx.from && ctx.from.id;
        const st = uid && ctx.chat.type === 'private' && isAdmin(uid) && state.get(uid);
        if (!st) return next();
        const txt = ctx.message.text;
        if (txt && txt.startsWith('/')) { state.delete(uid); return next(); } // a command always cancels the pending step
        try {
            if (st.step === 'price') {
                const v = Number(String(txt || '').replace(/[$\s]/g, ''));
                if (!isFinite(v) || v <= 0 || v > 10000 || Math.abs(v * 100 - Math.round(v * 100)) > 1e-6) return ctx.reply('⚠️ តម្លៃមិនត្រឹមត្រូវ។ សូមផ្ញើលេខ ឧ. 3 ឬ 2.5', cancelKb);
                const p = PRODUCTS[st.id], old = p.price;
                p.price = Math.round(v * 100) / 100;
                await saveSetting('product:' + st.id, { price: p.price, title: p.title });
                state.delete(uid);
                return ctx.reply(`✅ ប្តូរតម្លៃពី ${old}$ ទៅ ${p.price}$ ហើយ។ QR ថ្មីនឹងប្រើតម្លៃនេះ។`, mainMenu());
            }
            if (st.step === 'title') {
                if (!txt) return;
                const p = PRODUCTS[st.id]; p.title = txt.trim().slice(0, 100);
                await saveSetting('product:' + st.id, { price: p.price, title: p.title });
                state.delete(uid);
                return ctx.reply('✅ បានប្តូរឈ្មោះ។', mainMenu());
            }
            if (st.step === 'text') {
                if (!txt) return;
                S[st.key] = txt.trim();
                await saveSetting(st.key, S[st.key]);
                state.delete(uid);
                return ctx.reply('✅ បានរក្សាទុក Text ថ្មី។', mainMenu());
            }
            if (st.step === 'btnadd') {
                const b = txt && parseButtons(txt);
                if (!b || !b.length) return ctx.reply('⚠️ ទម្រង់មិនត្រឹមត្រូវ។ ត្រូវតែ៖\nឈ្មោះប៊ូតុង | https://លីង', cancelKb);
                S.buttons.push(...b);
                await saveSetting('buttons', S.buttons);
                state.delete(uid);
                return ctx.reply(`✅ បានបន្ថែម ${b.length} ប៊ូតុង។`, mainMenu());
            }
            if (st.step === 'sendid') {
                if (!/^\d{3,15}$/.test((txt || '').trim())) return ctx.reply('⚠️ សូមផ្ញើ ID ជាលេខ។', cancelKb);
                st.to = (txt || '').trim(); st.step = 'compose';
                return ctx.reply('សូមផ្ញើសារដែលចង់ផ្ញើ (អត្ថបទ ឬរូបភាពជាមួយ caption)៖', cancelKb);
            }
            if (st.step === 'compose') {
                if (ctx.message.photo) { st.photo = ctx.message.photo[ctx.message.photo.length - 1].file_id; st.text = ctx.message.caption || ''; }
                else { st.text = txt; st.photo = null; }
                if (!st.text && !st.photo) return;
                st.step = 'btns'; st.buttons = [];
                return ctx.reply('ចង់បន្ថែមប៊ូតុងលីងក្រោមសារទេ? សូមផ្ញើជាទម្រង់៖\nឈ្មោះប៊ូតុង | https://លីង\n(ម្នាក់មួយបន្ទាត់) ឬចុច "មិនបន្ថែម"', Markup.inlineKeyboard([
                    [Markup.button.callback('មិនបន្ថែម', 'adm:s:nobtn')], [Markup.button.callback('❌ បោះបង់', 'adm:menu')]]));
            }
            if (st.step === 'btns') {
                const b = txt && parseButtons(txt);
                if (!b || !b.length) return ctx.reply('⚠️ ទម្រង់មិនត្រឹមត្រូវ។ ត្រូវតែ៖\nឈ្មោះប៊ូតុង | https://លីង', cancelKb);
                st.buttons = b;
                return preview(ctx, st);
            }
        } catch (e) {
            console.error('admin step:', e.stack || e.message);
            state.delete(uid);
            return ctx.reply('⚠️ មានបញ្ហា៖ ' + String(e.message).slice(0, 200), mainMenu()).catch(() => {});
        }
        return next();
    });
}

module.exports = { init, register, S, isAdmin, urlRows };
