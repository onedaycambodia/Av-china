// Tiny web server (no extra dependency) that lives in the same Railway service as the bot.
//   GET  /  (and /qr)        -> the free KHQR generator page (qr.html)
//   GET  /api/qr/config      -> { names: [...] } the receiver names from BAKONG_MERCHANT_NAME (first = default)
//   POST /api/qr/generate    -> builds a KHQR locally with bakong.createStandaloneKhqr (no Bakong API call, nothing saved)
//   GET  /healthz            -> "ok"
// Env: PORT (Railway sets it), QR_PAGE_DISABLED=1 to switch the /qr page off.
const http = require('http');
const fs = require('fs');
const path = require('path');
const bakong = require('./bakong');

const rate = new Map(); // ip -> [timestamps]
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of rate) if (!v.length || now - v[v.length - 1] > 3600000) rate.delete(k);
}, 600000).unref();

function clientIp(req) {
    const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return xf || req.socket.remoteAddress || 'x';
}
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readJson(req, limit = 4096) {
    return new Promise((resolve, reject) => {
        let size = 0; const chunks = [];
        req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
        req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch (e) { reject(e); } });
        req.on('error', reject);
    });
}

async function generate(req, res) {
    if (!bakong.isEnabled()) return send(res, 503, { ok: false, message: 'KHQR is not configured' });
    const now = Date.now(), ip = clientIp(req);
    const recent = (rate.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
    if (recent.length >= 20) return send(res, 429, { ok: false, message: 'Too many requests, try again later' });
    recent.push(now); rate.set(ip, recent);

    let body;
    try { body = await readJson(req); } catch (e) { return send(res, 400, { ok: false, message: 'Bad request' }); }
    const { amount, note, days, minutes, name } = body || {};
    const currency = String(body.currency || 'USD').toUpperCase() === 'KHR' ? 'KHR' : 'USD';
    const maxAmount = currency === 'KHR' ? 40000000 : 10000;
    const a = Number(amount);
    if (amount !== undefined && amount !== null && amount !== '' && (!Number.isFinite(a) || a < 0 || a > maxAmount)) {
        return send(res, 400, { ok: false, message: 'Invalid amount' });
    }
    try {
        send(res, 200, { ok: true, ...bakong.createStandaloneKhqr({ amount: a || 0, note, days, minutes, currency, merchantName: name }) });
    } catch (err) {
        console.error('standalone qr error:', err.message);
        send(res, 500, { ok: false, message: 'Could not generate QR' });
    }
}

function start() {
    const html = fs.readFileSync(path.join(__dirname, 'qr.html'));
    const server = http.createServer((req, res) => {
        const url = String(req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
        if (url === '/healthz') return send(res, 200, 'ok', 'text/plain');
        if (process.env.QR_PAGE_DISABLED === '1') return send(res, 404, 'Not found', 'text/plain');
        if (req.method === 'GET' && (url === '/' || url === '/qr')) return send(res, 200, html, 'text/html; charset=utf-8', { 'X-Robots-Tag': 'noindex' });
        if (req.method === 'GET' && url === '/api/qr/config') return send(res, 200, { names: bakong.merchantNames() });
        if (req.method === 'POST' && url === '/api/qr/generate') return generate(req, res);
        send(res, 404, 'Not found', 'text/plain');
    });
    const port = Number(process.env.PORT) || 3000;
    server.listen(port, () => console.log('web server (/qr) on port ' + port));
    server.on('error', e => console.error('web server error:', e.message));
    return server;
}

module.exports = { start };
