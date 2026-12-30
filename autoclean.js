// Deletes the messages of the buyer's private chat with the bot some seconds after he is approved into the channel.
// DELETE_AFTER_SEC: default 30, 0 = off. Telegram only lets a bot delete messages younger than 48 hours,
// and a bot can never remove the chat itself from the user's chat list.
const DELAY = process.env.DELETE_AFTER_SEC !== undefined ? Number(process.env.DELETE_AFTER_SEC) || 0 : 30;
let pool, telegramApi, busy = false;

function save(chatId, messageId, date) {
    pool.query('INSERT INTO bot_chat_msgs (chat_id, message_id, sent_at) VALUES ($1,$2,to_timestamp($3)) ON CONFLICT DO NOTHING',
        [chatId, messageId, date || Math.floor(Date.now() / 1000)]).catch(e => console.error('autoclean save:', e.message));
}

// Call once, before any other bot.use / handler.
function attach(bot, Telegram, db) {
    pool = db;
    telegramApi = bot.telegram;
    if (!DELAY) return;
    // messages from the buyer (/start, texts, photos)
    bot.use((ctx, next) => {
        const m = ctx.message;
        if (m && m.chat.type === 'private') save(m.chat.id, m.message_id, m.date);
        return next();
    });
    // messages from the bot: every send / copy / forward, including ctx.reply
    const original = Telegram.prototype.callApi;
    Telegram.prototype.callApi = async function (method, payload, ...rest) {
        const res = await original.call(this, method, payload, ...rest);
        // the message that carries the bottom keyboard is kept: deleting it can remove the keyboard
        if (/^(send|copy|forward)/.test(method) && !(payload && payload.reply_markup && payload.reply_markup.keyboard)) {
            for (const m of [].concat(res)) {
                const chatId = Number((m && m.chat && m.chat.id) || (payload && payload.chat_id));
                if (m && m.message_id && chatId > 0) save(chatId, m.message_id, m.date); // positive id = private chat
            }
        }
        return res;
    };
}

async function init() {
    await pool.query('CREATE TABLE IF NOT EXISTS bot_chat_msgs (chat_id BIGINT NOT NULL, message_id BIGINT NOT NULL, sent_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (chat_id, message_id))');
    await pool.query('CREATE TABLE IF NOT EXISTS bot_wipes (chat_id BIGINT PRIMARY KEY, due_at TIMESTAMPTZ NOT NULL)');
    if (!DELAY) return;
    setInterval(run, 5000).unref(); // due times are in the database, so they survive a restart
    setInterval(() => pool.query("DELETE FROM bot_chat_msgs WHERE sent_at < NOW() - interval '48 hours'").catch(() => {}), 3600000).unref();
}

async function schedule(chatId) {
    if (!DELAY) return;
    await pool.query('INSERT INTO bot_wipes (chat_id, due_at) VALUES ($1, NOW() + make_interval(secs => $2)) ON CONFLICT (chat_id) DO UPDATE SET due_at = EXCLUDED.due_at', [chatId, DELAY]);
}

async function wipe(chatId) {
    const r = await pool.query("SELECT message_id FROM bot_chat_msgs WHERE chat_id=$1 AND sent_at > NOW() - interval '48 hours' ORDER BY message_id", [chatId]);
    const ids = r.rows.map(x => Number(x.message_id));
    for (let i = 0; i < ids.length; i += 100) { // Telegram accepts at most 100 per call
        const part = ids.slice(i, i + 100);
        try { await telegramApi.callApi('deleteMessages', { chat_id: chatId, message_ids: part }); }
        catch (e) {
            if (e.code === 429) throw e; // flood limit: keep everything and retry on the next round
            console.error('autoclean delete:', chatId, e.message);
        }
        await pool.query('DELETE FROM bot_chat_msgs WHERE chat_id=$1 AND message_id = ANY($2::bigint[])', [chatId, part]);
    }
    await pool.query('DELETE FROM bot_wipes WHERE chat_id=$1', [chatId]);
}

async function run() {
    if (busy) return;
    busy = true;
    try {
        const r = await pool.query('SELECT chat_id FROM bot_wipes WHERE due_at <= NOW() LIMIT 20');
        for (const x of r.rows) await wipe(Number(x.chat_id));
    } catch (e) { console.error('autoclean:', e.message); }
    finally { busy = false; }
}

module.exports = { attach, init, schedule, run, DELAY };
