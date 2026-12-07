// HSK 语法助手 - 一体化服务器
// 启动: node server.js
// 浏览器打开: http://localhost:3001
// 同时提供静态文件 + DeepSeek API 代理，同源无跨域问题
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3001;
const DEEPSEEK_HOST = 'api.deepseek.com';
const DEEPSEEK_PATH = '/v1/chat/completions';
const GROQ_HOST = 'api.groq.com';
const GROQ_PATH = '/openai/v1/audio/transcriptions';
const GROQ_CLIENT_PATH = '/groq' + GROQ_PATH;
// 豆包（火山方舟 Ark）纠错复核代理：Key 只存服务器端 doubao-key.txt
const DOUBAO_HOST = 'ark.cn-beijing.volces.com';
const DOUBAO_PATH = '/api/v3/chat/completions';
const DOUBAO_CLIENT_PATH = '/v1/doubao/chat/completions';
const DOUBAO_DEFAULT_MODEL = 'doubao-seed-2-1-pro-260915';

// 从 api-key.txt 读取 API Key
function loadApiKey() {
    const keyFile = path.join(__dirname, 'api-key.txt');
    try {
        const content = fs.readFileSync(keyFile, 'utf-8');
        const lines = content.split(/\r?\n/);
        for (let line of lines) {
            const trimmed = line.trim();
            if (trimmed && !trimmed.startsWith('#')) return trimmed;
        }
    } catch (e) { /* 文件不存在 */ }
    return process.env.DEEPSEEK_API_KEY || null;
}

let API_KEY = loadApiKey();

// 从 groq-key.txt 读取 Groq API Key（语音转文字，免费额度）
function loadGroqKey() {
    const keyFile = path.join(__dirname, 'groq-key.txt');
    try {
        const content = fs.readFileSync(keyFile, 'utf-8');
        const lines = content.split(/\r?\n/);
        for (let line of lines) {
            const trimmed = line.trim();
            if (trimmed && !trimmed.startsWith('#')) return trimmed;
        }
    } catch (e) { /* 文件不存在 */ }
    return process.env.GROQ_API_KEY || null;
}

let GROQ_API_KEY = loadGroqKey();

// 从 doubao-key.txt 读取豆包配置：第 1 行 = API Key，第 2 行（可选）= 模型名或端点 ID，默认 doubao-seed-2-1-pro-260628（Seed 2.1 Pro）
function loadDoubaoConfig() {
    const keyFile = path.join(__dirname, 'doubao-key.txt');
    try {
        const content = fs.readFileSync(keyFile, 'utf-8');
        const lines = content.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
        if (!lines.length) return null;
        return { key: lines[0], model: lines[1] || process.env.DOUBAO_MODEL || DOUBAO_DEFAULT_MODEL };
    } catch (e) { /* 文件不存在 */ }
    if (process.env.DOUBAO_API_KEY) return { key: process.env.DOUBAO_API_KEY, model: process.env.DOUBAO_MODEL || DOUBAO_DEFAULT_MODEL };
    return null;
}

let DOUBAO_CONFIG = loadDoubaoConfig();

// 从小红书数据接口配置读取：
// 第 1 行 = 第三方数据接口 Key
// 第 2 行（可选）= 接口地址（默认按提供商自动选）
// 第 3 行（可选）= 提供商：dataxapi（默认）/ socialtoai / everyinfra
function loadXhsConfig() {
    const keyFile = path.join(__dirname, 'xhs-key.txt');
    const DEFAULTS = { dataxapi: 'https://api.dataxapi.com', socialtoai: 'https://api.socialtoai.com', everyinfra: 'https://api.everyinfra.com' };
    try {
        const content = fs.readFileSync(keyFile, 'utf-8');
        const rawLines = content.split(/\r?\n/);
        const key = String(rawLines[0] || '').trim();
        if (!key || key.startsWith('#')) return null;
        const baseLine = String(rawLines[1] || '').trim();
        const providerLine = String(rawLines[2] || '').trim();
        const provider = (providerLine || process.env.XHS_PROVIDER || 'dataxapi').toLowerCase();
        return { key: key, base: (baseLine || DEFAULTS[provider] || process.env.XHS_API_BASE || 'https://api.dataxapi.com').replace(/\/+$/, ''), provider: provider };
    } catch (e) { /* 文件不存在 */ }
    if (process.env.XHS_API_KEY) {
        const provider = (process.env.XHS_PROVIDER || 'dataxapi').toLowerCase();
        return { key: process.env.XHS_API_KEY, base: (process.env.XHS_API_BASE || DEFAULTS[provider] || 'https://api.dataxapi.com').replace(/\/+$/, ''), provider: provider };
    }
    return null;
}

let XHS_CONFIG = loadXhsConfig();

// MIME 类型映射
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8',
};

// 静态文件服务
function serveStatic(req, res) {
    let filePath = req.url;
    // 去掉查询参数（?v=xxx 等缓存版本号），否则会被当成文件名的一部分导致 404
    const queryIdx = filePath.indexOf('?');
    if (queryIdx >= 0) filePath = filePath.substring(0, queryIdx);
    if (filePath === '' || filePath === '/') filePath = '/index.html';
    try { filePath = decodeURIComponent(filePath); } catch (e) { /* 保留原样 */ }
    // 安全：防止路径穿越
    filePath = path.normalize(filePath).replace(/^(\.\.[\/\\])+/, '');
    const fullPath = path.join(__dirname, filePath);

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';

    fs.readFile(fullPath, (err, data) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('404 Not Found');
            return;
        }
        const headers = { 'Content-Type': contentType };
        // 代码文件（HTML/JS/CSS）禁止缓存：开发中频繁改动，避免浏览器一直用旧版页面/脚本
        if (ext === '.html' || ext === '.js' || ext === '.css') {
            headers['Cache-Control'] = 'no-store, no-cache, must-revalidate';
        }
        res.writeHead(200, headers);
        res.end(data);
    });
}

// API 代理
function handleProxy(req, res) {
    if (!API_KEY) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '服务器未配置 API Key，请创建 api-key.txt' }));
        return;
    }

    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
        console.log(`[API] → DeepSeek  ${new Date().toLocaleTimeString()}  ${body.length} bytes`);

        const options = {
            hostname: DEEPSEEK_HOST,
            port: 443,
            path: DEEPSEEK_PATH,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + API_KEY,
                'Content-Length': Buffer.byteLength(body)
            },
            timeout: 180000
        };

        const proxyReq = https.request(options, (proxyRes) => {
            res.writeHead(proxyRes.statusCode, {
                'Content-Type': 'application/json; charset=utf-8'
            });

            let responseBody = '';
            proxyRes.on('data', chunk => { responseBody += chunk; });
            proxyRes.on('end', () => {
                console.log(`[API] ← DeepSeek  ${proxyRes.statusCode}  ${responseBody.length} bytes`);
                res.end(responseBody);
            });
        });

        proxyReq.on('error', (err) => {
            console.error('[API] 请求失败:', err.message);
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'API 请求失败: ' + err.message }));
        });

        proxyReq.on('timeout', () => {
            proxyReq.destroy();
            res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'API 请求超时' }));
        });

        proxyReq.write(body);
        proxyReq.end();
    });
}

// 豆包（火山方舟 Ark）纠错复核代理：模型名由服务器强制指定，客户端只传消息
function handleDoubaoProxy(req, res) {
    if (!DOUBAO_CONFIG || !DOUBAO_CONFIG.key || !DOUBAO_CONFIG.model) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '豆包未配置完整：请在 doubao-key.txt 第1行填 API Key、第2行填模型名或端点 ID（如 ep-xxx 或 doubao-seed-2-0-lite-xxx），然后 POST /reload-key' }));
        return;
    }

    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
        let payload;
        try {
            payload = JSON.parse(body || '{}');
        } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '无效的 JSON 请求体' }));
            return;
        }
        payload.model = DOUBAO_CONFIG.model;
        const outBody = JSON.stringify(payload);
        console.log(`[Doubao] → 豆包复核  ${new Date().toLocaleTimeString()}  ${outBody.length} bytes  model=${DOUBAO_CONFIG.model}`);

        const options = {
            hostname: DOUBAO_HOST,
            port: 443,
            path: DOUBAO_PATH,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + DOUBAO_CONFIG.key,
                'Content-Length': Buffer.byteLength(outBody)
            },
            timeout: 120000
        };

        const proxyReq = https.request(options, (proxyRes) => {
            res.writeHead(proxyRes.statusCode, {
                'Content-Type': 'application/json; charset=utf-8'
            });
            let responseBody = '';
            proxyRes.on('data', chunk => { responseBody += chunk; });
            proxyRes.on('end', () => {
                console.log(`[Doubao] ← 豆包复核  ${proxyRes.statusCode}  ${responseBody.length} bytes`);
                res.end(responseBody);
            });
        });

        proxyReq.on('error', (err) => {
            console.error('[Doubao] 请求失败:', err.message);
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '豆包请求失败: ' + err.message }));
        });

        proxyReq.on('timeout', () => {
            proxyReq.destroy();
            res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '豆包请求超时' }));
        });

        proxyReq.write(outBody);
        proxyReq.end();
    });
}

// 小红书笔记搜索代理：支持多家第三方数据接口（dataxapi / socialtoai / everyinfra），统一返回 {items:[{title,text,likes,url,published_at}]}
// 构造上游请求：不同提供商的接口格式不同
function buildXhsSearchRequest(q, sortNewest, kind) {
    const prov = (XHS_CONFIG && XHS_CONFIG.provider) || 'dataxapi';
    const base = (XHS_CONFIG && XHS_CONFIG.base) || 'https://api.dataxapi.com';
    if (prov === 'socialtoai') {
        if (kind === 'hot') return { method: 'POST', path: '/v1/trending', body: JSON.stringify({ platform: 'xiaohongshu' }), headers: { 'Content-Type': 'application/json' } };
        return { method: 'POST', path: '/v1/search', body: JSON.stringify({ platform: 'xiaohongshu', query: q }), headers: { 'Content-Type': 'application/json' } };
    }
    if (prov === 'everyinfra') {
        // EveryInfra 统一入口：POST /api/v1/social {"platform":"xiaohongshu","action":"search|trending","params":{...}}
        if (kind === 'hot') return { method: 'POST', path: '/api/v1/social', body: JSON.stringify({ platform: 'xiaohongshu', action: 'trending', params: { limit: 10 } }), headers: { 'Content-Type': 'application/json' } };
        return { method: 'POST', path: '/api/v1/social', body: JSON.stringify({ platform: 'xiaohongshu', action: 'search', params: { keyword: q, limit: 10, sort: sortNewest ? 'newest' : 'most_liked' } }), headers: { 'Content-Type': 'application/json' } };
    }
    // dataxapi 及其兼容接口（默认）
    return { method: 'GET', path: '/v1/xiaohongshu/notes/search?query=' + encodeURIComponent(q) + (sortNewest ? '&sort=newest' : '') };
}
// 容错解析：不同提供商返回字段不一样，统一映射
function extractXhsItems(json) {
    let arr = null;
    const d = (json && typeof json === 'object') ? (json.data || json) : {};
    if (Array.isArray(d)) arr = d;
    else if (Array.isArray(d.items)) arr = d.items;
    else if (Array.isArray(d.results)) arr = d.results;
    else if (Array.isArray(d.notes)) arr = d.notes;
    else if (Array.isArray(d.posts)) arr = d.posts;
    else if (Array.isArray(d.trending)) arr = d.trending;
    else if (Array.isArray(d.list)) arr = d.list;
    if (!Array.isArray(arr)) return [];
    return arr.slice(0, 10).map(function (it) {
        if (!it || typeof it !== 'object') return null;
        const m = it.metrics && typeof it.metrics === 'object' ? it.metrics : {};
        const likes = (typeof m.likes === 'number') ? m.likes : (typeof it.likes === 'number' ? it.likes : (typeof it.like_count === 'number' ? it.like_count : (typeof it.likesCount === 'number' ? it.likesCount : 0)));
        return {
            title: String(it.title || it.name || '').slice(0, 120),
            text: String(it.text || it.desc || it.content || it.description || it.caption || '').slice(0, 300),
            likes: likes,
            url: String(it.url || it.link || it.share_url || it.permalink || ''),
            published_at: String(it.published_at || it.publish_time || it.created_at || it.posted_at || it.time || ''),
            isVideo: !!(it.is_video === true || String(it.type || '').toLowerCase() === 'video' || (typeof it.duration_sec === 'number' && it.duration_sec > 0) || (typeof it.duration_seconds === 'number' && it.duration_seconds > 0) || it.video_url)
        };
    }).filter(function (it) { return it && (it.title || it.text); });
}
function handleXhsSearch(res, q, sortNewest, kind) {
    if (!XHS_CONFIG || !XHS_CONFIG.key) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '小红书搜索未配置：请在 xhs-key.txt 第1行填第三方数据接口 Key，第3行填提供商（dataxapi / socialtoai / everyinfra）' }));
        return;
    }
    let reqSpec = null;
    try {
        reqSpec = buildXhsSearchRequest(q, sortNewest, kind);
    } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '无效的搜索词' }));
        return;
    }
    let host = '', path = '';
    try {
        const u = new URL((XHS_CONFIG.base || 'https://api.dataxapi.com') + reqSpec.path);
        host = u.hostname; path = u.pathname + u.search;
    } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '小红书接口地址无效' }));
        return;
    }
    const headers = { 'Accept': 'application/json', 'Authorization': 'Bearer ' + XHS_CONFIG.key };
    if (reqSpec.headers) Object.assign(headers, reqSpec.headers);
    if (reqSpec.body) headers['Content-Length'] = Buffer.byteLength(reqSpec.body);
    const proxyReq = https.request({
        hostname: host, port: 443, path: path, method: reqSpec.method || 'GET',
        headers: headers,
        timeout: 20000
    }, (proxyRes) => {
        let body = '';
        proxyRes.setEncoding('utf8');
        proxyRes.on('data', chunk => { body += chunk; });
        proxyRes.on('end', () => {
            let json = {};
            try { json = JSON.parse(body); } catch (e) { /* 非 JSON 忽略 */ }
            if (proxyRes.statusCode !== 200) {
                res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: '小红书搜索失败：' + proxyRes.statusCode }));
                return;
            }
            const items = extractXhsItems(json);
            // 两类分开：文字帖（写文章素材）与视频帖（只放「参考视频」链接，用户点开登录看）
            const videos = items.filter(function (it) { return it.isVideo; }).slice(0, 6).map(function (it) { return { title: it.title, url: it.url, likes: it.likes }; });
            const textCandidates = items.filter(function (it) { return !it.isVideo; });
            // 只选「文字版」笔记：优先返回正文有实质文字内容的笔记（纯图片帖没有可参考的文字，不适合喂给 AI）
            const hasText = function (it) { return (String(it.text || '').replace(/[#@\s\u4e00-\u9fff]/g, '').length >= 6) || (String(it.text || '').replace(/\s/g, '').length >= 15); };
            // 信息量打分：文字长、数字/数据多、有步骤/方法/原理等干货标记的笔记排在前面（避免选到泛泛而谈的笔记）
            const infoScore = function (it) {
                const t = String(it.text || '');
                let s = Math.min(t.replace(/\s/g, '').length, 120);
                const digits = (t.match(/[0-9０-９%％]/g) || []).length;
                s += Math.min(digits, 40) * 1.5;
                if (/[1-9０-９]\.|①|②|③|④|步骤|做法|方法|攻略|技巧|配方|比例|用量|原理|原因|注意|避坑|干货|教程|科普|知识/.test(t)) s += 25;
                if (/\d+\s*(分钟|小时|天|克|毫升|元|度|次|个|%)/.test(t)) s += 25;
                if (String(it.title || '').length >= 10) s += 10;
                return s;
            };
            const textNotes = textCandidates.filter(hasText);
            const pool = (textNotes.length >= 2 ? textNotes : textCandidates);
            const finalItems = pool.slice().sort(function (a, b) { return infoScore(b) - infoScore(a); }).slice(0, 10);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ items: finalItems, videos: videos }));
        });
    });
    proxyReq.on('error', (err) => {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '小红书搜索请求失败: ' + err.message }));
    });
    proxyReq.on('timeout', () => {
        proxyReq.destroy();
        res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '小红书搜索超时' }));
    });
    proxyReq.end(reqSpec.body || undefined);
}

// ===== 免费新闻热榜聚合（抖音 / 微博 / B站 / 百度）：小红书接口不可用时的兜底 =====
let newsHotCache = null; // { t, items }

function serverGetText(urlStr, headers, ms){
    return new Promise(function(resolve, reject){
        let u;
        try { u = new URL(urlStr); } catch (e) { return reject(e); }
        const mod = (u.protocol === 'http:') ? http : https;
        const req = mod.get({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'http:' ? 80 : 443),
            path: u.pathname + u.search,
            headers: Object.assign({
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
                'Accept': 'application/json, text/plain, */*'
            }, headers || {})
        }, function(resp){
            let body = '';
            resp.setEncoding('utf8');
            resp.on('data', function(c){ body += c; if (body.length > 800000) { try { req.destroy(); } catch (e) {} } });
            resp.on('end', function(){
                clearTimeout(timer);
                if (resp.statusCode !== 200) return reject(new Error('HTTP ' + resp.statusCode));
                resolve(body);
            });
            resp.on('error', reject);
        });
        const timer = setTimeout(function(){ try { req.destroy(new Error('timeout')); } catch (e) {} }, ms || 12000);
        req.on('error', function(err){ clearTimeout(timer); reject(err); });
    });
}

async function fetchNewsHotItems(){
    const sources = [
        { name: '抖音热点', get: async function(){
            const txt = await serverGetText('https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/', null, 12000);
            const j = JSON.parse(txt);
            const arr = (j && j.word_list) || [];
            return arr.map(function(x){ const w = String(x.word || '').trim(); return { title: w, url: 'https://www.douyin.com/search/' + encodeURIComponent(w), source: '抖音热点' }; }).filter(function(x){ return x.title; });
        } },
        { name: '微博热搜', get: async function(){
            const txt = await serverGetText('https://weibo.com/ajax/side/hotSearch', { 'Referer': 'https://weibo.com/' }, 12000);
            const j = JSON.parse(txt);
            const arr = (j && j.data && j.data.realtime) || [];
            return arr.map(function(x){ const w = String(x.word || x.note || '').trim(); return { title: w, url: 'https://s.weibo.com/weibo?q=' + encodeURIComponent(w), source: '微博热搜' }; }).filter(function(x){ return x.title; });
        } },
        { name: 'B站热搜', get: async function(){
            const txt = await serverGetText('https://api.bilibili.com/x/web-interface/search/square?limit=10', null, 12000);
            const j = JSON.parse(txt);
            const arr = (j && j.data && j.data.trending && j.data.trending.list) || [];
            return arr.map(function(x){ const w = String(x.keyword || x.show_name || '').trim(); return { title: w, url: 'https://search.bilibili.com/all?keyword=' + encodeURIComponent(w), source: 'B站热搜' }; }).filter(function(x){ return x.title; });
        } },
        { name: '百度热搜', get: async function(){
            const txt = await serverGetText('https://top.baidu.com/api/board?platform=wise&tab=realtime', null, 12000);
            const j = JSON.parse(txt);
            const out = [];
            const cards = (j && j.data && j.data.cards) || [];
            cards.forEach(function(c){
                ((c && c.content) || []).forEach(function(seg){
                    if (!seg) return;
                    const list = Array.isArray(seg.content) ? seg.content : (Array.isArray(seg) ? seg : []);
                    list.forEach(function(it){
                        if (it && it.word) out.push({ title: String(it.word).trim(), url: String(it.url || ''), source: '百度热搜' });
                    });
                });
            });
            return out.filter(function(x){ return x.title; });
        } }
    ];
    const results = await Promise.allSettled(sources.map(function(s){ return s.get(); }));
    const items = [];
    const seen = new Set();
    results.forEach(function(r){
        if (r.status !== 'fulfilled' || !Array.isArray(r.value)) return;
        r.value.forEach(function(it){
            if (!it || !it.title) return;
            const k = String(it.title).slice(0, 24);
            if (seen.has(k)) return;
            seen.add(k);
            items.push({ title: String(it.title).slice(0, 60), url: String(it.url || '').slice(0, 500), source: String(it.source || '热榜') });
        });
    });
    return items.slice(0, 45);
}

function handleNewsHot(res){
    if (newsHotCache && Date.now() - newsHotCache.t < 600000 && (newsHotCache.items || []).length) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ items: newsHotCache.items }));
        return;
    }
    fetchNewsHotItems().then(function(items){
        if (items.length) newsHotCache = { t: Date.now(), items: items };
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ items: items }));
    }).catch(function(e){
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ items: (newsHotCache && newsHotCache.items) || [], error: String((e && e.message) || e) }));
    });
}

// Groq 语音转文字代理（multipart/form-data 直接流转发）
function handleGroqProxy(req, res) {
    if (!GROQ_API_KEY) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '服务器未配置 Groq API Key，请创建 groq-key.txt 或设置环境变量 GROQ_API_KEY' }));
        return;
    }

    const options = {
        hostname: GROQ_HOST,
        port: 443,
        path: GROQ_PATH,
        method: 'POST',
        headers: {
            'Authorization': 'Bearer ' + GROQ_API_KEY,
            'Content-Type': req.headers['content-type'] || 'multipart/form-data',
            'Content-Length': req.headers['content-length'] || 0
        },
        timeout: 180000
    };

    const proxyReq = https.request(options, (proxyRes) => {
        res.writeHead(proxyRes.statusCode, {
            'Content-Type': proxyRes.headers['content-type'] || 'application/json; charset=utf-8'
        });
        proxyRes.pipe(res);
    });

    proxyReq.on('error', (err) => {
        console.error('[Groq] 请求失败:', err.message);
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Groq 请求失败: ' + err.message }));
    });

    proxyReq.on('timeout', () => {
        proxyReq.destroy();
        res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Groq 请求超时' }));
    });

    req.pipe(proxyReq);
}

// 北语 TTS 语音合成代理（hsk.blcu.edu.cn/tts，返回音频流）
function handleTtsProxy(req, res) {
    let query = '';
    const qIndex = req.url.indexOf('?');
    if (qIndex >= 0) query = req.url.slice(qIndex + 1);
    const params = new URLSearchParams(query);
    const text = params.get('text') || '';
    if (!text) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '缺少 text 参数' }));
        return;
    }
    const speed = params.get('speed') || '5';
    const voice = params.get('voice') || '1';
    const volume = params.get('volume') || '5';
    const upstreamPath = '/tts?text=' + encodeURIComponent(text) + '&speed=' + encodeURIComponent(speed) + '&voice=' + encodeURIComponent(voice) + '&volume=' + encodeURIComponent(volume);
    const options = {
        hostname: 'hsk.blcu.edu.cn',
        port: 443,
        path: upstreamPath,
        method: 'GET',
        headers: {
            'User-Agent': 'Mozilla/5.0',
            'Referer': 'https://hsk.blcu.edu.cn/'
        },
        timeout: 30000
    };
    const proxyReq = https.get(options, (proxyRes) => {
        if (proxyRes.statusCode !== 200) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'TTS 上游返回 ' + proxyRes.statusCode }));
            return;
        }
        res.writeHead(200, { 'Content-Type': proxyRes.headers['content-type'] || 'audio/mpeg' });
        proxyRes.pipe(res);
    });
    proxyReq.on('error', (err) => {
        console.error('[TTS] 请求失败:', err.message);
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'TTS 请求失败: ' + err.message }));
    });
    proxyReq.on('timeout', () => {
        proxyReq.destroy();
        res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'TTS 请求超时' }));
    });
}

// 新闻搜索代理（百度新闻搜索，无需 API Key，国内可访问）
function handleNewsSearchProxy(req, res) {
    let query = '';
    const qIndex = req.url.indexOf('?');
    if (qIndex >= 0) query = req.url.slice(qIndex + 1);
    const params = new URLSearchParams(query);
    const q = (params.get('q') || '').trim();
    if (!q) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '缺少 q 参数' }));
        return;
    }
    const searchPath = '/s?tn=news&word=' + encodeURIComponent(q) + '&rtt=4';
    const options = {
        hostname: 'www.baidu.com',
        port: 443,
        path: searchPath,
        method: 'GET',
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9'
        },
        timeout: 20000
    };
    const proxyReq = https.get(options, (proxyRes) => {
        if (proxyRes.statusCode !== 200) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '新闻搜索上游返回 ' + proxyRes.statusCode }));
            return;
        }
        let body = '';
        proxyRes.setEncoding('utf8');
        proxyRes.on('data', chunk => { body += chunk; });
        proxyRes.on('end', () => {
            const items = [];
            const seen = new Set();
            const stripTags = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
            // 新闻结果块：<h3 class="c-title..."> / <h3 class="news-title...">
            const h3Re = /<h3[^>]*class="[^"]*(?:c-title|news-title)[^"]*"[^>]*>([\s\S]*?)<\/h3>/g;
            let m;
            while ((m = h3Re.exec(body)) !== null && items.length < 15) {
                const inner = m[1];
                const aRe = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i;
                const am = aRe.exec(inner);
                const title = stripTags(inner);
                const link = am ? am[1].replace(/^\/\//, 'https://') : '';
                if (!title || seen.has(title)) continue;
                seen.add(title);
                // 尝试取该标题块后面的简介文本（最多向后找 800 字符内的文字）
                const tail = body.slice(m.index + m[0].length, m.index + m[0].length + 900);
                let txt = stripTags(tail).replace(/\s+/g, ' ');
                const lt = txt.indexOf('<');
                if (lt >= 0) txt = txt.slice(0, lt);
                items.push({ title, link, pubDate: '', snippet: txt.slice(0, 120) });
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ items }));
        });
    });
    proxyReq.on('error', (err) => {
        console.error('[NewsSearch] 请求失败:', err.message);
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '新闻搜索失败: ' + err.message }));
    });
    proxyReq.on('timeout', () => {
        proxyReq.destroy();
        res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '新闻搜索超时' }));
    });
}

// 图片搜索代理（Bing 图片搜索，无需 API Key，国内可访问）
// www.bing.com 会 302 到 cn.bing.com：依次尝试 www/cn/global 并自动跟随重定向；
// 部分网络会拒绝 Node 的 TLS 指纹，最后用系统 curl 兜底（curl 的 TLS 指纹与浏览器一致）。
// 优先返回 Bing 自己的 CDN 缩略图（turl，不会被防盗链拦截），没有时再返回原图 murl。
function bingFetchHtml(hostname, pathAndQuery, depth, callback) {
    if (depth <= 0) { callback(new Error('redirect too deep')); return; }
    const options = {
        hostname: hostname,
        port: 443,
        path: pathAndQuery,
        method: 'GET',
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9'
        },
        timeout: 15000
    };
    const proxyReq = https.get(options, (proxyRes) => {
        if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode) && proxyRes.headers.location) {
            proxyRes.resume();
            let loc = String(proxyRes.headers.location);
            if (loc.startsWith('//')) loc = 'https:' + loc;
            try {
                const u = new URL(loc);
                if (u.protocol !== 'https:' && u.protocol !== 'http:') { callback(new Error('bad redirect')); return; }
                bingFetchHtml(u.hostname, u.pathname + u.search, depth - 1, callback);
            } catch (e) { callback(e); }
            return;
        }
        if (proxyRes.statusCode !== 200) { callback(new Error('upstream ' + proxyRes.statusCode)); return; }
        let body = '';
        proxyRes.setEncoding('utf8');
        proxyRes.on('data', chunk => { body += chunk; });
        proxyRes.on('end', () => callback(null, body));
    });
    proxyReq.on('error', (err) => callback(err));
    proxyReq.on('timeout', () => { proxyReq.destroy(); callback(new Error('timeout')); });
}

function extractBingImageUrls(body) {
    const urls = [];
    const seen = new Set();
    const cleanUrl = function (u) {
        u = String(u || '');
        u = u.replace(/\\u002f/g, '/').replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&').replace(/&quot;/g, '');
        u = u.trim();
        if (!/^https?:\/\//i.test(u)) return '';
        if (u.length > 800) return '';
        return u;
    };
    const add = function (u) {
        u = cleanUrl(u);
        if (u && !seen.has(u)) { seen.add(u); urls.push(u); }
    };
    // ① Bing CDN 缩略图 turl（防盗链安全，优先）
    const tRe1 = /&quot;turl&quot;:&quot;(.*?)&quot;/g;
    const tRe2 = /"turl"\s*:\s*"(.*?)"/g;
    let m;
    while ((m = tRe1.exec(body)) !== null && urls.length < 8) add(m[1]);
    while ((m = tRe2.exec(body)) !== null && urls.length < 8) add(m[1]);
    // ② 原图 murl
    const mRe1 = /&quot;murl&quot;:&quot;(.*?)&quot;/g;
    const mRe2 = /"murl"\s*:\s*"(.*?)"/g;
    while ((m = mRe1.exec(body)) !== null && urls.length < 12) add(m[1]);
    while ((m = mRe2.exec(body)) !== null && urls.length < 12) add(m[1]);
    // ③ 页面里的 Bing 缩略图 <img src="https://tse*.bing.net/...">
    const sRe = /src="(https:\/\/tse[^"]*bing\.net[^"]*)"/g;
    while ((m = sRe.exec(body)) !== null && urls.length < 12) add(m[1]);
    return urls;
}

// Windows 上 execFile('curl.exe') 会解析到 System32 的 curl（对部分站点静默失败），
// 优先用 Git/系统 PATH 里的 `curl`，找不到（ENOENT）再退回 `curl.exe`。
function runCurl(args, options, callback) {
    const { execFile } = require('child_process');
    const tryCmd = function (name) {
        execFile(name, args, options, function (err, stdout, stderr) {
            if (err && (err.code === 'ENOENT' || String(err.message || '').indexOf('ENOENT') !== -1) && name !== 'curl.exe') {
                tryCmd('curl.exe');
                return;
            }
            callback(err, stdout, stderr);
        });
    };
    tryCmd('curl');
}

function bingSearchViaCurl(q, aspect, mkt, callback) {
    const mkUrl = function (host) {
        return 'https://' + host + '/images/search?q=' + encodeURIComponent(q) + '&form=HDRSC2&mkt=' + encodeURIComponent(mkt) + (aspect === 'wide' ? '&qft=+filterui:aspect-wide' : '');
    };
    const urls = [mkUrl('global.bing.com'), mkUrl('www.bing.com')];
    const tryIdx = function (idx) {
        if (idx >= urls.length) { callback(new Error('curl 全部上游失败')); return; }
        runCurl(['-s', '-L', '--max-time', '20', '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36', urls[idx]], { maxBuffer: 4 * 1024 * 1024, windowsHide: true, timeout: 25000, encoding: 'utf8' }, (err, stdout) => {
            const body = String(stdout || '');
            if (err || !body || !extractBingImageUrls(body).length) { tryIdx(idx + 1); return; }
            callback(null, body);
        });
    };
    tryIdx(0);
}

function handleImageSearchProxy(req, res) {
    let query = '';
    const qIndex = req.url.indexOf('?');
    if (qIndex >= 0) query = req.url.slice(qIndex + 1);
    const params = new URLSearchParams(query);
    const q = (params.get('q') || '').trim();
    const aspect = (params.get('aspect') || '').trim();
    const mkt = (params.get('mkt') || 'en-US').trim();
    if (!q) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '缺少 q 参数' }));
        return;
    }
    // aspect=wide 时请求 Bing 返回横向图片；mkt=en-US 时结果更偏向英文图片（避免图片带中文文字）
    const searchPath = '/images/search?q=' + encodeURIComponent(q) + '&form=HDRSC2&mkt=' + encodeURIComponent(mkt) + (aspect === 'wide' ? '&qft=+filterui:aspect-wide' : '');
    // 国内网络：www.bing.com → 302 → cn.bing.com；其他网络再试 global.bing.com
    const hosts = ['www.bing.com', 'cn.bing.com', 'global.bing.com'];
    let lastErr = null;

    const respondOk = function (urls) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ url: urls[0] || '', urls: urls }));
    };
    const respondFail = function () {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '图片搜索失败：' + (lastErr && lastErr.message ? lastErr.message : '所有上游均不可用') }));
    };

    function tryHost(idx) {
        if (idx >= hosts.length) {
            // 最后用 curl 兜底（部分网络会拒绝 Node 的 TLS 指纹，curl 与浏览器一致）
            bingSearchViaCurl(q, aspect, mkt, (err, body) => {
                if (err || !body) { lastErr = err || new Error('curl empty'); respondFail(); return; }
                const urls = extractBingImageUrls(body);
                if (!urls.length) { lastErr = new Error('curl 未解析到图片'); respondFail(); return; }
                respondOk(urls);
            });
            return;
        }
        const host = hosts[idx];
        bingFetchHtml(host, searchPath, 4, (err, body) => {
            if (err || !body) { lastErr = err || new Error('empty body'); tryHost(idx + 1); return; }
            const urls = extractBingImageUrls(body);
            if (!urls.length) { lastErr = new Error(host + ' 未解析到图片'); tryHost(idx + 1); return; }
            respondOk(urls);
        });
    }
    tryHost(0);
}

// ===== 图片相关性检查（豆包视觉）：服务器下载候选图 → base64 → 豆包判断与关键词是否直接相关 =====
function guessImageMime(url, buf){
    if (buf && buf.length >= 12) {
        if (buf[0] === 0xFF && buf[1] === 0xD8) return 'image/jpeg';
        if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E) return 'image/png';
        if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
        if (String.fromCharCode(buf[8], buf[9], buf[10], buf[11]) === 'WEBP') return 'image/webp';
    }
    const lower = String(url.split('?')[0] || '').toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.webp')) return 'image/webp';
    return 'image/jpeg';
}

function fetchImageBuffer(urlStr, callback){
    let parsed;
    try { parsed = new URL(urlStr); } catch (e) { return callback(e); }
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';
    const MAX_BYTES = 12 * 1024 * 1024;
    let curlTried = false;
    const tryCurl = function(){
        if (curlTried) { callback(new Error('fetch fail')); return; }
        curlTried = true;
        runCurl(['-s', '-L', '--max-time', '20', '-A', UA, urlStr], { maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 25000, encoding: 'buffer' }, function(err, stdout){
            if (err || !stdout || !stdout.length) { callback(err || new Error('empty')); return; }
            if (stdout.length > MAX_BYTES) { callback(new Error('too large')); return; }
            callback(null, stdout);
        });
    };
    const go = function(u, depth){
        if (depth <= 0) { tryCurl(); return; }
        let p;
        try { p = new URL(u); } catch (e) { tryCurl(); return; }
        const mod = (p.protocol === 'https:') ? https : http;
        const req = mod.get({
            hostname: p.hostname,
            port: p.port || (p.protocol === 'https:' ? 443 : 80),
            path: p.pathname + p.search,
            method: 'GET',
            headers: { 'User-Agent': UA, 'Accept': 'image/*,*/*;q=0.8', 'Referer': 'https://www.bing.com/' },
            timeout: 20000
        }, function(resp){
            if ([301, 302, 303, 307, 308].includes(resp.statusCode) && resp.headers.location) {
                resp.resume();
                let loc = String(resp.headers.location);
                if (loc.startsWith('//')) loc = p.protocol + ':' + loc;
                else if (loc.startsWith('/')) loc = p.protocol + '://' + p.host + loc;
                else if (!/^https?:\/\//i.test(loc)) loc = p.protocol + '://' + p.host + '/' + loc;
                go(loc, depth - 1);
                return;
            }
            if (resp.statusCode !== 200) { resp.resume(); tryCurl(); return; }
            const ct = String(resp.headers['content-type'] || '').toLowerCase();
            if (ct && ct.indexOf('image/') !== 0) { resp.resume(); tryCurl(); return; }
            const chunks = [];
            let size = 0;
            resp.on('data', function(c){ size += c.length; if (size > MAX_BYTES) { try { resp.destroy(); } catch (e) {} callback(new Error('too large')); return; } chunks.push(c); });
            resp.on('end', function(){ if (!size) { tryCurl(); return; } callback(null, Buffer.concat(chunks)); });
            resp.on('error', function(){ tryCurl(); });
        });
        req.on('error', function(){ tryCurl(); });
        req.on('timeout', function(){ req.destroy(); tryCurl(); });
    };
    go(urlStr, 3);
}

function handleCheckImageRelevance(req, res){
    const params = new URLSearchParams((req.url || '').split('?')[1] || '');
    const u = (params.get('u') || '').trim();
    const kw = (params.get('kw') || '').trim().slice(0, 80);
    if (!/^https?:\/\//i.test(u) || !kw) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ relevant: null, error: 'bad params' }));
        return;
    }
    fetchImageBuffer(u, function(err, buf){
        if (err || !buf || !DOUBAO_CONFIG || !DOUBAO_CONFIG.key || !DOUBAO_CONFIG.model) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ relevant: null, error: String((err && err.message) || 'doubao unavailable') }));
            return;
        }
        const mime = guessImageMime(u, buf);
        const payload = {
            model: DOUBAO_CONFIG.model,
            max_tokens: 16,
            temperature: 0,
            messages: [{ role: 'user', content: [
                { type: 'text', text: '判断这张图片的内容是否与关键词“' + kw + '”直接相关（图片主体就是关键词代表的物品/场景/主题）。只回答 yes 或 no，不要解释。' },
                { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + buf.toString('base64') } }
            ] }]
        };
        const outBody = JSON.stringify(payload);
        const opts = {
            hostname: DOUBAO_HOST, port: 443, path: DOUBAO_PATH, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + DOUBAO_CONFIG.key, 'Content-Length': Buffer.byteLength(outBody) },
            timeout: 60000
        };
        const preq = https.request(opts, function(pres){
            let rb = '';
            pres.setEncoding('utf8');
            pres.on('data', function(c){ rb += c; });
            pres.on('end', function(){
                let relevant = null;
                try {
                    const d = JSON.parse(rb);
                    const txt = String(d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content || '');
                    if (/^\s*yes/i.test(txt)) relevant = true;
                    else if (/^\s*no/i.test(txt)) relevant = false;
                } catch (e) {}
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ relevant: relevant }));
            });
        });
        preq.on('error', function(){
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ relevant: null, error: 'doubao error' }));
        });
        preq.on('timeout', function(){
            preq.destroy();
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ relevant: null, error: 'doubao timeout' }));
        });
        preq.write(outBody);
        preq.end();
    });
}

// 图片字节代理（/reading-image?u=...）：由服务器代为下载图片，规避原图防盗链/热链限制
function handleReadingImageProxy(req, res) {
    const params = new URLSearchParams((req.url || '').split('?')[1] || '');
    const rawUrl = (params.get('u') || '').trim();
    if (!/^https?:\/\//i.test(rawUrl) || rawUrl.length > 1200) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('bad url');
        return;
    }
    const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
    const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';
    let curlTried = false;

    const guessImageType = function (url, buf) {
        if (buf && buf.length >= 12) {
            if (buf[0] === 0xFF && buf[1] === 0xD8) return 'image/jpeg';
            if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E) return 'image/png';
            if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
            if (String.fromCharCode(buf[8], buf[9], buf[10], buf[11]) === 'WEBP') return 'image/webp';
        }
        const lower = String(url.split('?')[0] || '').toLowerCase();
        if (lower.endsWith('.png')) return 'image/png';
        if (lower.endsWith('.gif')) return 'image/gif';
        if (lower.endsWith('.webp')) return 'image/webp';
        return 'image/jpeg';
    };
    // 部分网络会拒绝 Node 的 TLS 指纹（Bing CDN 也会 ECONNRESET），curl 的 TLS 与浏览器一致
    const sendViaCurl = function (url) {
        if (res.headersSent) return;
        if (curlTried) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('fetch fail (tls reset)'); return; }
        curlTried = true;
        runCurl(['-s', '-L', '--max-time', '25', '-A', BROWSER_UA, '-e', 'https://www.bing.com/', url], { maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 30000, encoding: 'buffer' }, (err, stdout) => {
            if (res.headersSent) return;
            if (err || !stdout || !stdout.length) {
                res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('fetch fail: ' + (err && err.message ? err.message : 'empty'));
                return;
            }
            if (stdout.length > MAX_IMAGE_BYTES) {
                res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('image too large');
                return;
            }
            res.writeHead(200, {
                'Content-Type': guessImageType(url, stdout),
                'Content-Length': stdout.length,
                'Cache-Control': 'public, max-age=86400',
                'Access-Control-Allow-Origin': '*'
            });
            res.end(stdout);
        });
    };
    const fetchImage = function (url, depth) {
        if (depth <= 0) { sendViaCurl(url); return; }
        let parsed;
        try { parsed = new URL(url); } catch (e) { sendViaCurl(url); return; }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') { res.writeHead(400); res.end('bad protocol'); return; }
        const mod = parsed.protocol === 'https:' ? https : http;
        const options = {
            hostname: parsed.hostname,
            port: parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'GET',
            headers: {
                'User-Agent': BROWSER_UA,
                'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                'Referer': 'https://www.bing.com/'
            },
            timeout: 20000
        };
        const imgReq = mod.get(options, (imgRes) => {
            if ([301, 302, 303, 307, 308].includes(imgRes.statusCode) && imgRes.headers.location) {
                imgRes.resume();
                let loc = String(imgRes.headers.location);
                if (loc.startsWith('//')) loc = parsed.protocol + ':' + loc;
                else if (loc.startsWith('/')) loc = parsed.protocol + '://' + parsed.host + loc;
                else if (!/^https?:\/\//i.test(loc)) loc = parsed.protocol + '://' + parsed.host + '/' + loc;
                fetchImage(loc, depth - 1);
                return;
            }
            if (imgRes.statusCode !== 200) {
                imgRes.resume();
                res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('upstream ' + imgRes.statusCode);
                return;
            }
            const ct = String(imgRes.headers['content-type'] || '').toLowerCase();
            if (ct && ct.indexOf('image/') !== 0) {
                imgRes.resume();
                res.writeHead(415, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('not an image (' + ct + ')');
                return;
            }
            const len = parseInt(String(imgRes.headers['content-length'] || '0'), 10);
            if (len > MAX_IMAGE_BYTES) {
                imgRes.resume();
                res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('image too large');
                return;
            }
            res.writeHead(200, {
                'Content-Type': ct || 'image/jpeg',
                'Cache-Control': 'public, max-age=86400',
                'Access-Control-Allow-Origin': '*'
            });
            let size = 0;
            imgRes.on('data', chunk => {
                size += chunk.length;
                if (size > MAX_IMAGE_BYTES) {
                    try { imgRes.destroy(); } catch (e) {}
                    try { res.destroy(); } catch (e) {}
                    return;
                }
                res.write(chunk);
            });
            imgRes.on('end', () => { try { res.end(); } catch (e) {} });
            imgRes.on('error', () => { try { res.destroy(); } catch (e) {} });
        });
        imgReq.on('error', (err) => {
            if (res.headersSent) { try { res.destroy(); } catch (e) {} return; }
            if (String(err && err.message || '').indexOf('ECONNRESET') !== -1 || String(err && err.code || '').indexOf('ECONNRESET') !== -1) {
                sendViaCurl(url);
                return;
            }
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('fetch fail: ' + (err && err.message ? err.message : 'error'));
        });
        imgReq.on('timeout', () => {
            imgReq.destroy();
            if (!res.headersSent) sendViaCurl(url);
        });
    };
    fetchImage(rawUrl, 4);
}

// 腾讯云语音合成密钥（可选，本地文件 tencent-keys.txt，格式：SecretId,SecretKey,AppID）
function loadTencentKeys() {
    const keyFile = path.join(__dirname, 'tencent-keys.txt');
    try {
        const content = fs.readFileSync(keyFile, 'utf-8');
        // 自动去掉用户可能多带的【】[]()等符号，再按逗号拆分
        const parts = content.split(/[\s,，;；]+/)
            .map(s => s.replace(/[【】\[\]()（）「」"'`]/g, '').trim())
            .filter(Boolean);
        // 校验格式：第三个值 AppID 必须是纯数字、SecretKey 不能太短，避免把错误内容当密钥使用
        if (parts.length >= 3 && /^\d{4,12}$/.test(parts[2]) && parts[1].length >= 8) {
            return { secretId: parts[0], secretKey: parts[1], appId: parts[2] };
        }
        console.log('[TencentKeys] tencent-keys.txt 格式不正确（应为一行三个值：SecretId,SecretKey,AppID），腾讯云语音暂不可用');
    } catch (e) { /* 文件不存在 */ }
    if (process.env.TENCENT_SECRET_ID && process.env.TENCENT_SECRET_KEY) {
        return { secretId: process.env.TENCENT_SECRET_ID, secretKey: process.env.TENCENT_SECRET_KEY };
    }
    return null;
}
let TENCENT_KEYS = loadTencentKeys();
const crypto = require('crypto');
let WebSocketServer = null;
try{ WebSocketServer = require('ws').WebSocketServer; }catch(e){ WebSocketServer = null; }
const os = require('os');
function getLanIps(){
    const out = [];
    const ifs = os.networkInterfaces();
    for(const k of Object.keys(ifs)){
        for(const it of (ifs[k] || [])){
            if(it.family === 'IPv4' && !it.internal) out.push(it.address);
        }
    }
    return out;
}

// ===== 腾讯云语音合成（TextToVoice）公共部分 =====
// 基础合成单次上限：150 个汉字 / 500 个字母。长文本切成小段（汉字按 1、其他字符按 0.35 估算），
// 尽量在标点处断句，逐段合成后拼接 mp3（mp3 帧可直接拼接播放）。
function ttsTextUnits(text) {
    let u = 0;
    for (const ch of String(text || '')) {
        u += /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1 : 0.35;
    }
    return u;
}
function splitTtsText(text) {
    const t = String(text || '').trim();
    const chunks = [];
    let start = 0;
    while (start < t.length) {
        let end = Math.min(t.length, start + 330);
        while (end > start + 1 && ttsTextUnits(t.slice(start, end)) > 110) end--;
        const slice = t.slice(start, end);
        let cut = -1;
        for (let i = slice.length - 1; i >= Math.floor(slice.length * 0.35); i--) {
            if ('。！？；，、：,.!?;:…'.indexOf(slice[i]) >= 0) { cut = i; break; }
        }
        if (cut > 0) end = start + cut + 1;
        const part = t.slice(start, end).trim();
        if (part) chunks.push(part);
        start = end;
    }
    return chunks;
}

// 单次合成一段文本（TC3-HMAC-SHA256 签名）。cb(err, mp3Buffer)
function tencentTtsOnce(keys, text, voiceType, speed, lang, cb) {
    const host = 'tts.tencentcloudapi.com';
    const service = 'tts';
    const action = 'TextToVoice';
    const version = '2019-08-23';
    const ts = Math.floor(Date.now() / 1000);
    const date = new Date(ts * 1000).toISOString().slice(0, 10);
    const payload = JSON.stringify({
        Text: text, SessionId: 'hsk' + Date.now() + Math.random().toString(36).slice(2, 8),
        VoiceType: voiceType, Codec: 'mp3', SampleRate: 16000,
        Speed: Number(speed) || 0, Volume: 0, ProjectId: 0, PrimaryLanguage: lang
    });
    const sha256Hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
    const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
    const hashedPayload = sha256Hex(payload);
    const canonicalHeaders = 'content-type:application/json; charset=utf-8\nhost:' + host + '\nx-tc-action:' + action.toLowerCase() + '\n';
    const signedHeaders = 'content-type;host;x-tc-action';
    const canonicalRequest = 'POST\n/\n\n' + canonicalHeaders + '\n' + signedHeaders + '\n' + hashedPayload;
    const secretDate = hmac('TC3' + keys.secretKey, date);
    const secretService = hmac(secretDate, service);
    const secretSigning = hmac(secretService, 'tc3_request');
    const stringToSign = 'TC3-HMAC-SHA256\n' + ts + '\n' + date + '/' + service + '/tc3_request\n' + sha256Hex(canonicalRequest);
    const signature = hmac(secretSigning, stringToSign).toString('hex');
    const authorization = 'TC3-HMAC-SHA256 Credential=' + keys.secretId + '/' + date + '/' + service + '/tc3_request, SignedHeaders=' + signedHeaders + ', Signature=' + signature;
    const options = {
        hostname: host, port: 443, path: '/', method: 'POST',
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-TC-Action': action, 'X-TC-Version': version,
            'X-TC-Timestamp': String(ts), 'X-TC-Region': 'ap-guangzhou',
            'X-TC-Language': 'zh-CN', 'Authorization': authorization,
            'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 30000
    };
    const proxyReq = https.request(options, (proxyRes) => {
        let body = '';
        proxyRes.setEncoding('utf8');
        proxyRes.on('data', chunk => { body += chunk; });
        proxyRes.on('end', () => {
            let json = {};
            try { json = JSON.parse(body); } catch (e) {}
            if (proxyRes.statusCode !== 200 || (json.Response && json.Response.Error)) {
                const err = json.Response && json.Response.Error;
                cb(new Error((err && (err.Code + ' ' + err.Message)) || ('上游返回 ' + proxyRes.statusCode)));
                return;
            }
            const audioB64 = json.Response && json.Response.Audio;
            if (!audioB64) { cb(new Error('腾讯云未返回音频')); return; }
            cb(null, Buffer.from(audioB64, 'base64'));
        });
    });
    proxyReq.on('error', (err) => cb(err));
    proxyReq.on('timeout', () => { proxyReq.destroy(); cb(new Error('腾讯云请求超时')); });
    proxyReq.write(payload);
    proxyReq.end();
}

// 词法分析（分词 + 词性标注）：THULAC 常驻 Python 进程（pip install thulac）
// 协议：stdin 每行 {"id":n,"text":"..."}，stdout 每行 {"id":n,"tokens":[{"w":词,"pos":词性}]}
let posWorker = null;
let posWorkerSeq = 0;
const posWorkerQueue = new Map();
function ensurePosWorker() {
    if (posWorker) return posWorker;
    const pyCmd = (process.platform === 'win32') ? 'python' : 'python3';
    try {
        const cp = require('child_process');
        posWorker = cp.spawn(pyCmd, [path.join(__dirname, 'pos_worker.py')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }) });
        let buf = '';
        posWorker.stdout.on('data', function(chunk){
            buf += chunk.toString('utf8');
            let idx;
            while ((idx = buf.indexOf('\n')) !== -1) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                if (!line) continue;
                try {
                    const msg = JSON.parse(line);
                    const cb = posWorkerQueue.get(msg.id);
                    if (cb) { posWorkerQueue.delete(msg.id); cb(msg.error ? new Error(msg.error) : null, msg.tokens || []); }
                } catch (e) { /* 忽略 "Model loaded succeed" 等非 JSON 行 */ }
            }
        });
        posWorker.stderr.on('data', function(){});
        posWorker.on('error', function(){ posWorker = null; });
        posWorker.on('exit', function(){ posWorker = null; });
        console.log('[PosTag] THULAC 词性标注常驻进程已启动（' + pyCmd + ' pos_worker.py）');
    } catch (e) {
        posWorker = null;
        console.log('[PosTag] 无法启动 THULAC：请先 pip install thulac（Ubuntu: sudo pip3 install thulac）');
    }
    return posWorker;
}

function posTagText(text, cb) {
    const worker = ensurePosWorker();
    if (!worker || !worker.stdin || !worker.stdin.writable) {
        cb(new Error('THULAC 词法分析不可用（请安装 Python + pip install thulac）'));
        return;
    }
    const id = ++posWorkerSeq;
    const timer = setTimeout(function(){
        if (posWorkerQueue.has(id)) {
            posWorkerQueue.delete(id);
            cb(new Error('THULAC 词法分析超时'));
        }
    }, 20000);
    posWorkerQueue.set(id, function(err, tokens){
        clearTimeout(timer);
        cb(err, tokens);
    });
    try {
        worker.stdin.write(JSON.stringify({ id: id, text: text }) + '\n');
    } catch (e) {
        clearTimeout(timer);
        posWorkerQueue.delete(id);
        cb(e);
    }
}

// 长文本分片合成，拼接为一段 mp3。cb(err, mp3Buffer)
function tencentTtsMulti(keys, text, voiceType, speed, lang, cb) {
    const chunks = splitTtsText(text);
    if (!chunks.length) { cb(new Error('缺少 text 参数')); return; }
    const parts = [];
    let finished = false;
    const next = (i) => {
        if (finished) return;
        if (i >= chunks.length) { finished = true; cb(null, Buffer.concat(parts)); return; }
        tencentTtsOnce(keys, chunks[i], voiceType, speed, lang, (err, buf) => {
            if (err) { finished = true; cb(err); return; }
            parts.push(buf);
            next(i + 1);
        });
    };
    next(0);
}

function sendTtsAudio(res, err, audio) {
    if (err) {
        console.log('[TencentTTS] 合成失败:', err.message);
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
        return;
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': audio.length });
    res.end(audio);
}

// ===== 腾讯云一句话识别（SentenceRecognition REST）：上传的音频(≤60秒) → 中文文字 =====
// VoiceFormat 支持：mp3 / wav / pcm / m4a / aac / ogg-opus 等
function tencentAsrSentence(keys, base64Data, voiceFormat, cb) {
    const host = 'asr.tencentcloudapi.com';
    const service = 'asr';
    const action = 'SentenceRecognition';
    const version = '2019-06-14';
    const ts = Math.floor(Date.now() / 1000);
    const date = new Date(ts * 1000).toISOString().slice(0, 10);
    let payload;
    try {
        const audioBuf = Buffer.from(String(base64Data || ''), 'base64');
        payload = JSON.stringify({
            ProjectId: 0,
            SubServiceType: 2,
            EngSerViceType: '16k_zh',
            SourceType: 1,
            VoiceFormat: voiceFormat,
            Data: String(base64Data || ''),
            DataLen: audioBuf.length,
            FilterDirty: 0,
            FilterModal: 0,
            FilterPunc: 0,
            ConvertNumMode: 1
        });
    } catch (e) {
        cb(new Error('音频数据不是合法 base64'));
        return;
    }
    const sha256Hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
    const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
    const hashedPayload = sha256Hex(payload);
    const canonicalHeaders = 'content-type:application/json; charset=utf-8\nhost:' + host + '\nx-tc-action:' + action.toLowerCase() + '\n';
    const signedHeaders = 'content-type;host;x-tc-action';
    const canonicalRequest = 'POST\n/\n\n' + canonicalHeaders + '\n' + signedHeaders + '\n' + hashedPayload;
    const secretDate = hmac('TC3' + keys.secretKey, date);
    const secretService = hmac(secretDate, service);
    const secretSigning = hmac(secretService, 'tc3_request');
    const stringToSign = 'TC3-HMAC-SHA256\n' + ts + '\n' + date + '/' + service + '/tc3_request\n' + sha256Hex(canonicalRequest);
    const signature = hmac(secretSigning, stringToSign).toString('hex');
    const authorization = 'TC3-HMAC-SHA256 Credential=' + keys.secretId + '/' + date + '/' + service + '/tc3_request, SignedHeaders=' + signedHeaders + ', Signature=' + signature;
    const options = {
        hostname: host, port: 443, path: '/', method: 'POST',
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-TC-Action': action, 'X-TC-Version': version,
            'X-TC-Timestamp': String(ts), 'X-TC-Region': 'ap-guangzhou',
            'X-TC-Language': 'zh-CN', 'Authorization': authorization,
            'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 60000
    };
    const proxyReq = https.request(options, (proxyRes) => {
        let body = '';
        proxyRes.setEncoding('utf8');
        proxyRes.on('data', chunk => { body += chunk; });
        proxyRes.on('end', () => {
            let json = {};
            try { json = JSON.parse(body); } catch (e) {}
            if (proxyRes.statusCode !== 200 || (json.Response && json.Response.Error)) {
                const err = json.Response && json.Response.Error;
                cb(new Error((err && (err.Code + ' ' + err.Message)) || ('上游返回 ' + proxyRes.statusCode)));
                return;
            }
            const text = json.Response && json.Response.Result;
            if (text == null) { cb(new Error('腾讯云未返回识别文字（音频可能超过 60 秒）')); return; }
            cb(null, String(text));
        });
    });
    proxyReq.on('error', (err) => cb(err));
    proxyReq.on('timeout', () => { proxyReq.destroy(); cb(new Error('腾讯云识别超时')); });
    proxyReq.write(payload);
    proxyReq.end();
}

// POST /asr-tencent：学生上传的 mp3 等音频转文字（JSON：{ data: base64, format: 'mp3' }）
function handleTencentAsrProxy(req, res) {
    if (!TENCENT_KEYS || !TENCENT_KEYS.secretId) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '服务器未配置腾讯云密钥（tencent-keys.txt）' }));
        return;
    }
    let body = '';
    req.on('data', chunk => {
        body += chunk;
        // base64 音频上限约 12MB（腾讯一句话识别单条音频 ≤3MB，超出会被上游拒绝）
        if (body.length > 16000000) { body = body.slice(0, 16000000); }
    });
    req.on('end', () => {
        let p = {};
        try { p = JSON.parse(body || '{}'); } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '请求体不是合法 JSON' }));
            return;
        }
        const data = String(p.data || '').trim();
        const format = String(p.format || '').toLowerCase();
        const allowed = { 'mp3': 'mp3', 'wav': 'wav', 'm4a': 'm4a', 'aac': 'aac', 'ogg': 'ogg-opus', 'opus': 'ogg-opus', 'pcm': 'pcm', 'silk': 'silk', 'speex': 'speex', 'amr': 'amr' };
        if (!data || data.length < 100) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '缺少 data（base64 音频）' }));
            return;
        }
        if (!allowed[format]) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '不支持的音频格式：' + (format || '未知') }));
            return;
        }
        tencentAsrSentence(TENCENT_KEYS, data, allowed[format], (err, text) => {
            if (err) {
                console.log('[TencentASR] 识别失败:', err.message);
                res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: err.message }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ text: text }));
        });
    });
}

// ===== 学习报告：学生一键上传（/report-upload），老师在自己的电脑打开 /reports 下载 =====
const REPORTS_DIR = path.join(__dirname, 'reports');
function ensureReportsDir() {
    try { if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true }); } catch (e) {}
}
// 可选密码：在服务器目录创建 reports-password.txt（内容为密码），或设置环境变量 REPORTS_PASSWORD
function loadReportsPassword() {
    try {
        const p = fs.readFileSync(path.join(__dirname, 'reports-password.txt'), 'utf-8').trim();
        if (p) return p;
    } catch (e) {}
    return String(process.env.REPORTS_PASSWORD || '').trim();
}
const REPORTS_PASSWORD = loadReportsPassword();
function reportsPasswordOk(req) {
    if (!REPORTS_PASSWORD) return true;
    try {
        const u = new URL(req.url, 'http://localhost');
        return u.searchParams.get('p') === REPORTS_PASSWORD;
    } catch (e) { return false; }
}
function safeReportName(raw) {
    const base = String(raw || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
    return (base || 'report').slice(0, 60);
}
function reportTimestamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds());
}
function serverEscapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function handleReportUpload(req, res) {
    let body = '';
    req.on('data', chunk => {
        body += chunk;
        if (body.length > 30000000) body = body.slice(0, 30000000);
    });
    req.on('end', () => {
        let p = {};
        try { p = JSON.parse(body || '{}'); } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '请求体不是合法 JSON' }));
            return;
        }
        const content = String(p.content || '').trim();
        if (!content) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '缺少报告内容' }));
            return;
        }
        ensureReportsDir();
        const user = safeReportName(p.user || 'student');
        let filename = reportTimestamp() + '_' + user + '.txt';
        if (fs.existsSync(path.join(REPORTS_DIR, filename))) {
            filename = reportTimestamp() + '_' + user + '_' + Math.random().toString(36).slice(2, 6) + '.txt';
        }
        fs.writeFile(path.join(REPORTS_DIR, filename), '\uFEFF' + content, 'utf-8', (err) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: '写入失败: ' + err.message }));
                return;
            }
            console.log('[Report] 收到学习报告:', filename, '（学生：' + user + '）');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, filename: filename }));
        });
    });
}

// ===== 纠错示例库（云端）：老师管理示例，学生自动同步；可从已上传报告自动提取候选 =====
const CORRECTION_EXAMPLES_FILE = path.join(__dirname, 'correction-examples.json');
let correctionExamplesStore = null; // { version, updatedAt, examples:[{orig,corr,type,source,date}] }
function loadCorrectionExamplesStore(){
    if (correctionExamplesStore) return correctionExamplesStore;
    try{
        const raw = fs.readFileSync(CORRECTION_EXAMPLES_FILE, 'utf-8');
        const d = JSON.parse(raw);
        if (d && Array.isArray(d.examples)) correctionExamplesStore = { version: Number(d.version) || 0, updatedAt: d.updatedAt || '', examples: d.examples };
        else correctionExamplesStore = { version: 0, updatedAt: '', examples: [] };
    }catch(e){ correctionExamplesStore = { version: 0, updatedAt: '', examples: [] }; }
    return correctionExamplesStore;
}
function saveCorrectionExamplesStore(){
    if (!correctionExamplesStore) loadCorrectionExamplesStore();
    correctionExamplesStore.updatedAt = new Date().toISOString();
    correctionExamplesStore.version = (correctionExamplesStore.version || 0) + 1;
    try{ fs.writeFileSync(CORRECTION_EXAMPLES_FILE, JSON.stringify(correctionExamplesStore, null, 2), 'utf-8'); }catch(e){}
}
function correctionExampleKey(orig, corr){ return String(orig || '').replace(/\s+/g, '') + '||' + String(corr || '').replace(/\s+/g, ''); }
// 从已上传报告里提取「✏️ 你写的：X」+「✅ 正确：Y」作为候选示例
function extractReportCorrectionCandidates(){
    const candidates = [];
    const seen = new Set();
    let files = [];
    try{ files = fs.readdirSync(REPORTS_DIR).filter(function(f){ return /\.(md|txt)$/i.test(f); }); }catch(e){}
    for(const f of files){
        try{
            const text = String(fs.readFileSync(path.join(REPORTS_DIR, f), 'utf-8') || '');
            const lines = text.split(/\r?\n/);
            for(let i = 0; i < lines.length; i++){
                const m1 = lines[i].match(/✏️ 你写的[：:]\s*(.*)/);
                if(!m1) continue;
                const orig = String(m1[1] || '').trim();
                let corr = '';
                for(let j = i + 1; j < Math.min(i + 4, lines.length); j++){
                    const m2 = lines[j].match(/✅ 正确[：:]\s*(.*)/);
                    if(m2){ corr = String(m2[1] || '').trim(); break; }
                }
                if(!orig || !corr || orig === corr) continue;
                if(orig.length > 60 || corr.length > 60) continue;
                const key = correctionExampleKey(orig, corr);
                if(seen.has(key)) continue;
                seen.add(key);
                candidates.push({ orig: orig, corr: corr, type: '', source: '报告提取', date: '' });
            }
        }catch(e){}
    }
    return candidates;
}
function handleCorrectionExamplesApi(req, res){
    const store = loadCorrectionExamplesStore();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, version: store.version, updatedAt: store.updatedAt, examples: store.examples || [] }));
}
function handleExamplesAdminPage(req, res){
    if (!reportsPasswordOk(req)) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>🧠 纠错示例库管理</title></head><body style="font-family:system-ui;max-width:520px;margin:40px auto;padding:0 16px;"><h2>🧠 纠错示例库管理（需要密码）</h2><form method="get" action="/examples-admin"><input type="password" name="p" placeholder="请输入密码" autofocus><button type="submit">进入</button></form></body></html>');
        return;
    }
    const store = loadCorrectionExamplesStore();
    const candidates = extractReportCorrectionCandidates();
    const curatedKeys = new Set((store.examples || []).map(function(e){ return correctionExampleKey(e.orig, e.corr); }));
    const newCandidates = candidates.filter(function(c){ return !curatedKeys.has(correctionExampleKey(c.orig, c.corr)); });
    const pParam = REPORTS_PASSWORD ? ('&p=' + encodeURIComponent(REPORTS_PASSWORD)) : '';
    const pField = REPORTS_PASSWORD ? '<input type="hidden" name="p" value="' + serverEscapeHtml(REPORTS_PASSWORD) + '">' : '';
    const rows = (store.examples || []).map(function(e, i){
        return '<tr><td>' + serverEscapeHtml(e.orig) + '</td><td>' + serverEscapeHtml(e.corr) + '</td><td>' + serverEscapeHtml(e.type || '') + '</td><td><a href="/examples-admin?action=delete&i=' + i + pParam + '" onclick="return confirm(\'确定删除这条示例？\')">✕ 删除</a></td></tr>';
    }).join('');
    const candRows = newCandidates.slice(0, 200).map(function(c){
        const q = '&orig=' + encodeURIComponent(c.orig) + '&corr=' + encodeURIComponent(c.corr);
        return '<tr><td>' + serverEscapeHtml(c.orig) + '</td><td>' + serverEscapeHtml(c.corr) + '</td><td><a href="/examples-admin?action=approve' + q + pParam + '">✅ 收录</a></td></tr>';
    }).join('');
    const addForm = '<form method="get" action="/examples-admin" style="margin-top:16px;"><input type="hidden" name="action" value="add">' + pField + '<input name="orig" placeholder="错误原句" required><input name="corr" placeholder="正确句子" required><input name="type" placeholder="错误类型（可选）"><button type="submit">➕ 添加示例</button></form>';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>🧠 纠错示例库管理</title><style>body{font-family:system-ui;max-width:960px;margin:24px auto;padding:0 16px;}table{border-collapse:collapse;width:100%;margin:10px 0 24px;}td,th{border:1px solid #ddd;padding:6px 10px;text-align:left;font-size:14px;}a{color:#7c3aed;}input{padding:6px 8px;border:1px solid #ddd;border-radius:8px;margin-right:6px;}</style></head><body>'
        + '<h2>🧠 纠错示例库管理（学生自动同步）</h2>'
        + '<p>在这里维护的示例，学生下次打开网页时会自动同步并注入纠错提示词（优先于学生本机学到的示例）。版本 ' + store.version + ' · 更新于 ' + serverEscapeHtml(store.updatedAt || '—') + '</p>'
        + '<h3>✅ 已收录示例（' + (store.examples || []).length + '）</h3><table><tr><th>❌ 原句</th><th>✅ 改句</th><th>类型</th><th>操作</th></tr>' + (rows || '<tr><td colspan="4">暂无示例</td></tr>') + '</table>'
        + '<h3>🕐 从学生报告提取的候选（' + newCandidates.length + '）</h3><p style="color:#64748b;">打开本页时会自动扫描 reports/ 里的学习报告，把「错句本」里的 原句→改句 提取成候选；点「收录」加入上方示例库。</p><table><tr><th>❌ 原句</th><th>✅ 改句</th><th>操作</th></tr>' + (candRows || '<tr><td colspan="3">没有新候选</td></tr>') + '</table>'
        + '<h3>➕ 手动添加</h3>' + addForm
        + '</body></html>');
}
function handleExamplesAdminAction(req, res){
    if (!reportsPasswordOk(req)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('需要密码：在网址后面加 &p=密码');
        return;
    }
    let u = null;
    try{ u = new URL(req.url, 'http://localhost'); }catch(e){}
    const action = (u && u.searchParams.get('action')) || '';
    const store = loadCorrectionExamplesStore();
    if (action === 'delete') {
        const i = parseInt((u && u.searchParams.get('i')) || '', 10);
        if (Number.isFinite(i) && store.examples && store.examples[i]) { store.examples.splice(i, 1); saveCorrectionExamplesStore(); }
    } else if (action === 'add' || action === 'approve') {
        const orig = String((u && u.searchParams.get('orig')) || '').trim();
        const corr = String((u && u.searchParams.get('corr')) || '').trim();
        if (orig && corr && orig !== corr && orig.length <= 60 && corr.length <= 60) {
            const key = correctionExampleKey(orig, corr);
            store.examples = store.examples || [];
            if (!store.examples.some(function(e){ return correctionExampleKey(e.orig, e.corr) === key; })) {
                store.examples.unshift({ orig: orig, corr: corr, type: String((u && u.searchParams.get('type')) || '').trim(), source: '老师', date: new Date().toISOString().slice(0, 10) });
                if (store.examples.length > 500) store.examples = store.examples.slice(0, 500);
                saveCorrectionExamplesStore();
            }
        }
    }
    res.writeHead(302, { 'Location': '/examples-admin' + (REPORTS_PASSWORD ? ('?p=' + encodeURIComponent(REPORTS_PASSWORD)) : '') });
    res.end();
}
function handleReportsPage(req, res) {
    if (!reportsPasswordOk(req)) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>📚 学习报告（需要密码）</title></head><body style="font-family:system-ui;max-width:520px;margin:40px auto;padding:0 16px;"><h2>📚 学习报告（需要密码）</h2><form method="get" action="/reports"><input type="password" name="p" placeholder="请输入密码" autofocus><button type="submit">进入</button></form></body></html>');
        return;
    }
    ensureReportsDir();
    let files = [];
    try { files = fs.readdirSync(REPORTS_DIR).filter(f => /\.(md|txt)$/i.test(f)).sort().reverse(); } catch (e) {}
    const pParam = REPORTS_PASSWORD ? ('&p=' + encodeURIComponent(REPORTS_PASSWORD)) : '';
    const rows = files.map(f => '<tr><td>' + serverEscapeHtml(f) + '</td><td><a href="/reports/download?f=' + encodeURIComponent(f) + pParam + '">⬇️ 下载</a></td></tr>').join('');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>📚 学习报告</title><style>body{font-family:system-ui;max-width:860px;margin:24px auto;padding:0 16px;}table{border-collapse:collapse;width:100%;}td,th{border:1px solid #ddd;padding:8px 12px;text-align:left;}a{color:#0f766e;}</style></head><body><h2>📚 学习报告（共 ' + files.length + ' 份）</h2><p>学生点「一键上传报告到服务器」后，报告会出现在这里。点击「下载」保存到你的电脑。</p><table><tr><th>文件名</th><th>操作</th></tr>' + (rows || '<tr><td colspan="2">暂无报告</td></tr>') + '</table></body></html>');
}
function handleReportDownload(req, res) {
    if (!reportsPasswordOk(req)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('需要密码：/reports/download?f=文件名&p=密码');
        return;
    }
    let f = '';
    try { f = new URL(req.url, 'http://localhost').searchParams.get('f') || ''; } catch (e) {}
    const safe = path.basename(f);
    if (!/\.(md|txt)$/i.test(safe)) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('非法文件名');
        return;
    }
    const filePath = path.join(REPORTS_DIR, safe);
    fs.readFile(filePath, (err, data) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('文件不存在');
            return;
        }
        res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': 'attachment; filename="' + encodeURIComponent(safe) + '"'
        });
        res.end(data);
    });
}

function parseTtsParams(params) {
    const text = (params.get('text') || '').trim();
    // 可选音色参数：腾讯云 VoiceType（默认 101001 智瑜·女），前端选择「腾讯云音色」时传入
    const voiceParam = parseInt(params.get('voice') || '101001', 10);
    const voiceType = (voiceParam >= 101001 && voiceParam <= 101051) ? voiceParam : 101001;
    const speed = params.get('speed') || '0';
    // 可选语言参数：1=中文，2=英文（腾讯云 PrimaryLanguage）
    const langParam = parseInt(params.get('lang') || '1', 10);
    const primaryLang = (langParam >= 1 && langParam <= 4) ? langParam : 1;
    return { text, voiceType, speed, primaryLang };
}

// ========== 微软 Edge TTS 代理（/tts-edge?text=...&voice=...&rate=...） ==========
// 浏览器 WebSocket 握手无法带桌面版 Edge 的 User-Agent，容易被微软 DRM 拒绝；
// 服务器直连 Bing 合成（Sec-MS-GEC v2 算法与 edge-tts 7.x 一致），任何浏览器都能稳定朗读。
const EDGE_TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_SEC_GEC_VERSION = '2-143.0.3650.75';
const EDGE_TTS_WSS = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const EDGE_TTS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0';
const EDGE_TTS_ALLOWED_VOICES = new Set([
    'zh-CN-XiaoxiaoNeural', 'zh-CN-YunxiNeural', 'zh-CN-YunyangNeural', 'zh-CN-XiaoyiNeural', 'zh-CN-YunjianNeural',
    'en-US-AriaNeural', 'en-US-GuyNeural', 'en-GB-SoniaNeural', 'ja-JP-NanamiNeural', 'ja-JP-KeitaNeural',
    'ko-KR-SunHiNeural', 'ko-KR-InJoonNeural', 'es-ES-ElviraNeural', 'fr-FR-DeniseNeural', 'de-DE-KatjaNeural',
    'ru-RU-SvetlanaNeural', 'th-TH-PremwadeeNeural', 'it-IT-ElsaNeural', 'vi-VN-HoaiMyNeural', 'id-ID-GadisNeural', 'sk-SK-ViktoriaNeural'
]);
const EDGE_SHA256_INITIAL = [0x6A09E667,0xBB67AE85,0x3C6EF372,0xA54FF53A,0x510E527F,0x9B05688C,0x1F83D9AB,0x5BE0CD19];
const EDGE_SHA256_STATE   = [0xFD9FBEA2,0x91243CE7,0xBE499094,0xCD2E1E0A,0x6C006F49,0x04BD35AB,0xFEB0A7E4,0x03EFFBD2];
const EDGE_SHA256_SCHEDULE= [0xEB24BF9E,0x1558691F,0xA0C09EE2,0x0CFA32BA,0xA622EE8C,0xD1DD9491,0xC0DD25A0,0xF9E70AB6,0xF0C31573,0x7058CE4E,0x7188E606,0x00E5AB33,0xD258B060,0x72766564];
const EDGE_SHA256_K = [0x428A2F98,0x71374491,0xB5C0FBCF,0xE9B5DBA5,0x3956C25B,0x59F111F1,0x923F82A4,0xAB1C5ED5,0xD807AA98,0x12835B01,0x243185BE,0x550C7DC3,0x72BE5D74,0x80DEB1FE,0x9BDC06A7,0xC19BF174,0xE49B69C1,0xEFBE4786,0x0FC19DC6,0x240CA1CC,0x2DE92C6F,0x4A7484AA,0x5CB0A9DC,0x76F988DA,0x983E5152,0xA831C66D,0xB00327C8,0xBF597FC7,0xC6E00BF3,0xD5A79147,0x06CA6351,0x14292967,0x27B70A85,0x2E1B2138,0x4D2C6DFC,0x53380D13,0x650A7354,0x766A0ABB,0x81C2C92E,0x92722C85,0xA2BFE8A1,0xA81A664B,0xC24B8B70,0xC76C51A3,0xD192E819,0xD6990624,0xF40E3585,0x106AA070,0x19A4C116,0x1E376C08,0x2748774C,0x34B0BCB5,0x391C0CB3,0x4ED8AA4A,0x5B9CCA4F,0x682E6FF3,0x748F82EE,0x78A5636F,0x84C87814,0x8CC70208,0x90BEFFFA,0xA4506CEB,0xBEF9A3F7,0xC67178F2];
const EDGE_SHA256_ADJUSTMENT = 0xC9DC06A7;
const EDGE_SHA256_K_BLOCK = EDGE_SHA256_K.slice(0,14).concat([EDGE_SHA256_ADJUSTMENT]).concat(EDGE_SHA256_K.slice(15));
const EDGE_SIGMA0_ADJ = 0x059C0B80;
const EDGE_SIGMA1_ADJ = 0x000B92C0;
const EDGE_CS64_COEFFICIENTS = [
    [0xE82E91B1,0xB32700D0],[0x44DE24C6,0x88DFF51D],[0x3BEB65BC,0x29514038],[0xC89C5933,0xB328CBDF],
    [0x8D1EC211,0xD405B4D5],[0x314EF5D5,0x26E55F3C],[0xE92491B1,0x607801C6],[0xF0A5B9D5,0x82B2C1FB],
    [0x06064CF3,0xFA51A3DA],[0xDA79FA60,0x207CC464],[0xBED20560,0x3C3C74F3],[0x89F9C9F8,0xD2D14B61],
    [0x35FA38C6,0xBB04A2C1],[0xCB49E3C6,0xC5626167]
];
const EDGE_CS64_FACTOR = 0x82893933;
const EDGE_CS64_ADJ0 = 0xF2F90B1A;
const EDGE_CS64_ADJ1 = 0x0B1A0000;

function edgeRol16(v){ v >>>= 0; return ((v << 16) | (v >>> 16)) >>> 0; }
function edgeRotr(x, n){ return ((x >>> n) | (x << (32 - n))) >>> 0; }
function edgeSigma0(v){ return (edgeRotr(v, 7) ^ edgeRotr(v, 18) ^ (v >>> 3)) >>> 0; }
function edgeSigma1(v){ return (edgeRotr(v, 17) ^ edgeRotr(v, 19) ^ (v >>> 10)) >>> 0; }
function edgeSha256Rounds(state, words, firstRound, K){
    let a=state[0],b=state[1],c=state[2],d=state[3],e=state[4],f=state[5],g=state[6],h=state[7];
    for(let i=firstRound;i<64;i++){
        const S1 = (edgeRotr(e,6) ^ edgeRotr(e,11) ^ edgeRotr(e,25))>>>0;
        const ch = ((e&f)^((~e)&g))>>>0;
        const t1 = (h + S1 + ch + K[i] + words[i])>>>0;
        const S0 = (edgeRotr(a,2) ^ edgeRotr(a,13) ^ edgeRotr(a,22))>>>0;
        const maj = ((a&b)^(a&c)^(b&c))>>>0;
        const t2 = (S0 + maj)>>>0;
        h=g; g=f; f=e; e=(d+t1)>>>0; d=c; c=b; b=a; a=(t1+t2)>>>0;
    }
    return [a,b,c,d,e,f,g,h];
}
function edgeExpandSchedule(words, firstWord){
    for(let i=firstWord;i<64;i++){
        const x = words[i-2], y = words[i-15];
        const s1 = (edgeRotr(x,17) ^ edgeRotr(x,19) ^ (x >>> 10))>>>0;
        const s0 = (edgeRotr(y,7) ^ edgeRotr(y,18) ^ (y >>> 3))>>>0;
        words.push((s1 + words[i-7] + s0 + words[i-16])>>>0);
    }
}
function edgeSha256Init(data7){
    const words = new Array(14).fill(0);
    words[14] = ((data7[0]<<16)|(data7[1]<<8)|data7[2])>>>0;
    words[15] = (((data7[3]<<24)|(data7[4]<<16)|(data7[5]<<8)|data7[6])>>>0);
    for(let index=16;index<30;index++){
        let value = EDGE_SHA256_SCHEDULE[index-16];
        if(index-2>=14) value += (index===16) ? (edgeSigma1(words[index-2]) ^ EDGE_SIGMA1_ADJ) : edgeSigma1(words[index-2]);
        if(index-7>=14) value += words[index-7];
        if(index-15>=14) value += (index===29) ? (edgeSigma0(words[index-15]) ^ EDGE_SIGMA0_ADJ) : edgeSigma0(words[index-15]);
        words.push(value>>>0);
    }
    words.push((edgeSigma1(words[28]) + words[23] + edgeSigma0(words[15]) + words[14] + EDGE_SHA256_ADJUSTMENT - EDGE_SHA256_K[14])>>>0);
    edgeExpandSchedule(words, 31);
    const working = edgeSha256Rounds(EDGE_SHA256_STATE, words, 14, EDGE_SHA256_K_BLOCK);
    const out = [];
    for(let i=0;i<8;i++) out.push((EDGE_SHA256_INITIAL[i] + working[i])>>>0);
    return out;
}
function edgeSha256Digest(data){
    if(data.length < 7) throw new Error('token salt too short');
    const length = 57 + data.length;
    const padZeros = ((55 - length) % 64 + 64) % 64;
    const paddedLen = (data.length - 7) + 1 + padZeros + 8;
    const padded = new Uint8Array(paddedLen);
    padded.set(data.subarray(7));
    padded[data.length - 7] = 0x80;
    const dvp = new DataView(padded.buffer);
    dvp.setUint32(paddedLen - 8, Math.floor((length * 8) / 0x100000000));
    dvp.setUint32(paddedLen - 4, (length * 8) >>> 0);
    let state = edgeSha256Init(data.subarray(0, 7));
    for(let off=0; off<padded.length; off+=64){
        const words = [];
        const dvb = new DataView(padded.buffer, padded.byteOffset + off, 64);
        for(let i=0;i<16;i++) words.push(dvb.getUint32(i*4));
        edgeExpandSchedule(words, 16);
        const working = edgeSha256Rounds(state, words, 0, EDGE_SHA256_K);
        state = state.map((v,i)=>(v + working[i])>>>0);
    }
    const out = new Uint8Array(32);
    const dvo = new DataView(out.buffer);
    for(let i=0;i<8;i++) dvo.setUint32(i*4, state[i]);
    return out;
}
function edgeCs64Digest(data, digest){
    const keyA = ((digest[0] | (digest[1]<<8) | (digest[2]<<16) | (digest[3]<<24)) >>> 0) | 1;
    const keyB = ((digest[4] | (digest[5]<<8) | (digest[6]<<16) | (digest[7]<<24)) >>> 0) | 1;
    const factors = [Math.imul(keyA, EDGE_CS64_FACTOR)>>>0, Math.imul(keyB, EDGE_CS64_FACTOR)>>>0];
    const terms = [], offsets = [];
    for(let i=0;i<EDGE_CS64_COEFFICIENTS.length;i++){
        terms.push(Math.imul(EDGE_CS64_COEFFICIENTS[i][0], factors[i%2])>>>0);
        offsets.push(EDGE_CS64_COEFFICIENTS[i][1]);
    }
    const bytes = new Uint8Array(data.length + 1);
    bytes[0] = 0;
    bytes.set(data, 1);
    const pad = (4 - (bytes.length % 4)) % 4;
    const padded = new Uint8Array(bytes.length + pad);
    padded.set(bytes);
    let count = Math.floor(padded.length / 4);
    if(count % 2 === 1) count += 1;
    const dv = new DataView(padded.buffer);
    for(let idx=0; idx<count; idx++){
        const word = idx*4 < padded.length ? dv.getUint32(idx*4, true) : 0;
        const key = (idx%2===0) ? keyA : keyB;
        let term = Math.imul(word, key);
        let offset = Math.imul(edgeRol16(word), (idx%2===0) ? 0xEF0569FB : 0xC31713DB);
        if(idx===0){
            term = (term + Math.imul(EDGE_CS64_ADJ0, factors[0]))>>>0;
            offset = (offset + EDGE_CS64_ADJ1)>>>0;
        }
        terms.push(term>>>0);
        offsets.push(offset>>>0);
    }
    let swapAcc=0, swapLast=0, state=0, acc=0;
    for(let i=0;i<terms.length;i+=2){
        const x=terms[i], y=terms[i+1];
        let t = edgeRol16((offsets[i] + x)>>>0);
        let q = Math.imul(t, 0x76F50F34)>>>0;
        swapAcc = (swapAcc + ((Math.imul(edgeRol16(q), 0xC3EFEA97) + q)>>>0))>>>0;
        t = edgeRol16((offsets[i+1] + y)>>>0);
        q = Math.imul(t, 0x1881CE3C)>>>0;
        swapLast = (Math.imul(edgeRol16(q), 0x35BD1EC9) + q)>>>0;
        swapAcc = (swapAcc + swapLast)>>>0;
        state = (Math.imul(state, keyA) + x)>>>0;
        state = Math.imul(edgeRol16(state), 0xCF98B111)>>>0;
        state = Math.imul(edgeRol16(state), 0x87085B9F)>>>0;
        state = Math.imul(edgeRol16(state), 0x12CEB96D)>>>0;
        state = Math.imul(edgeRol16(state), 0x257E1D83)>>>0;
        acc = (acc + state)>>>0;
        let t2 = (Math.imul(state, keyB) + y)>>>0;
        t2 = Math.imul(edgeRol16(t2), 0xA27416F5)>>>0;
        t2 = Math.imul(edgeRol16(t2), 0xD38396FF)>>>0;
        state = Math.imul(edgeRol16(Math.imul(edgeRol16(t2), 0x7C932B89)>>>0), 0xBFA49F69)>>>0;
        acc = (acc + state)>>>0;
    }
    return [(swapLast ^ state)>>>0, (swapAcc ^ acc)>>>0];
}
function edgeTokenHash(data){
    const digest = edgeSha256Digest(data);
    const cs = edgeCs64Digest(data, digest);
    const csBuf = new Uint8Array(8);
    const dvcs = new DataView(csBuf.buffer);
    dvcs.setUint32(0, cs[0], true);
    dvcs.setUint32(4, cs[1], true);
    let csHex = '';
    for(let i=0;i<8;i++) csHex += csBuf[i].toString(16).padStart(2,'0');
    let dHex = '';
    for(let i=0;i<32;i++) dHex += digest[i].toString(16).padStart(2,'0');
    return csHex.toUpperCase() + '-' + dHex.toUpperCase();
}
function edgeTtsSecMsGec(){
    const unixSec = Math.floor(Date.now() / 1000);
    const bucket = unixSec - (unixSec % 300) + 11644473600;
    const ticksStr = (BigInt(bucket) * 10000000n).toString();
    const data = new TextEncoder().encode(ticksStr + EDGE_TRUSTED_TOKEN);
    return edgeTokenHash(data);
}
function edgeTtsDateString(){
    const d = new Date();
    const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const p2 = n => String(n).padStart(2,'0');
    return days[d.getUTCDay()] + ' ' + months[d.getUTCMonth()] + ' ' + p2(d.getUTCDate()) + ' ' + d.getUTCFullYear() + ' ' +
        p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()) + ' GMT+0000 (Coordinated Universal Time)';
}
function edgeTtsSsml(text, voiceName, rate){
    const esc = String(text || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
    let lang = 'zh-CN';
    const m = /^([a-z]{2,3}-[A-Z]{2})/.exec(voiceName);
    if (m) lang = m[1];
    let r = parseFloat(rate) || 1.0;
    if (r < 0.5) r = 0.5;
    if (r > 2) r = 2;
    const ratePct = Math.round((r - 1) * 100) + '%';
    return "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='" + lang + "'>" +
        "<voice name='" + voiceName + "'><prosody pitch='+0Hz' rate='" + ratePct + "' volume='+0%'>" +
        esc + "</prosody></voice></speak>";
}
const edgeTtsCache = new Map(); // cacheKey -> Buffer（最多 100 条）
function edgeTtsSynthesize(text, voiceName, rate, cb){
    const WS = (function(){ try { return require('ws'); } catch(e) { return null; } })();
    if (!WS) { cb(new Error('服务器缺少 ws 依赖')); return; }
    let secGec;
    try { secGec = edgeTtsSecMsGec(); } catch(e) { cb(e); return; }
    const connectionId = (function(){ try { return require('crypto').randomUUID().replace(/-/g, ''); } catch(e) { return Date.now().toString(16) + Math.random().toString(16).slice(2, 10); } })();
    const url = EDGE_TTS_WSS + '?TrustedClientToken=' + EDGE_TRUSTED_TOKEN + '&Sec-MS-GEC=' + secGec + '&Sec-MS-GEC-Version=' + EDGE_SEC_GEC_VERSION + '&ConnectionId=' + connectionId;
    let ws;
    try {
        ws = new WS(url, { headers: { 'User-Agent': EDGE_TTS_UA }, handshakeTimeout: 8000 });
    } catch(e) { cb(e); return; }
    const chunks = [];
    let finished = false;
    const finish = (err, buf) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        try { ws.terminate(); } catch(e) {}
        if (err) cb(err); else cb(null, buf);
    };
    const timer = setTimeout(() => finish(new Error('Edge TTS 超时')), 15000);
    ws.on('open', () => {
        const ts = edgeTtsDateString();
        const config = '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"true"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}';
        try {
            ws.send('X-Timestamp:' + ts + '\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n' + config + '\r\n');
            ws.send('X-RequestId:' + connectionId + '\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:' + ts + 'Z\r\nPath:ssml\r\n\r\n' + edgeTtsSsml(text, voiceName, rate));
        } catch(e) { finish(e); }
    });
    ws.on('message', (data, isBinary) => {
        if (!isBinary) {
            if (String(data).indexOf('Path:turn.end') !== -1) {
                if (!chunks.length) finish(new Error('Edge TTS 未返回音频'));
                else finish(null, Buffer.concat(chunks));
            }
            return;
        }
        const bytes = new Uint8Array(data);
        if (bytes.length > 2) {
            const headerLen = (bytes[0] << 8) | bytes[1];
            const start = 2 + headerLen;
            if (start < bytes.length) chunks.push(Buffer.from(bytes.subarray(start)));
        }
    });
    ws.on('error', (e) => finish(e || new Error('Edge TTS 连接失败')));
    ws.on('close', () => { if (!finished) finish(new Error('Edge TTS 连接被关闭')); });
}
function handleEdgeTtsProxy(req, res) {
    let query = '';
    const qIndex = req.url.indexOf('?');
    if (qIndex >= 0) query = req.url.slice(qIndex + 1);
    const params = new URLSearchParams(query);
    const text = (params.get('text') || '').trim();
    if (!text) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '缺少 text 参数' }));
        return;
    }
    if (text.length > 2000) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'text 过长（最多 2000 字）' }));
        return;
    }
    let voice = (params.get('voice') || 'zh-CN-XiaoxiaoNeural').trim();
    if (!EDGE_TTS_ALLOWED_VOICES.has(voice)) voice = 'zh-CN-XiaoxiaoNeural';
    let rate = parseFloat(params.get('rate') || '1');
    if (!isFinite(rate) || rate <= 0) rate = 1;
    const cacheKey = voice + '|' + rate.toFixed(2) + '|' + text;
    const hit = edgeTtsCache.get(cacheKey);
    if (hit) {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': hit.length });
        res.end(hit);
        return;
    }
    edgeTtsSynthesize(text, voice, rate, (err, buf) => {
        if (err) {
            console.log('[EdgeTTS] 合成失败:', err.message);
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: err.message }));
            return;
        }
        if (edgeTtsCache.size >= 100) {
            const firstKey = edgeTtsCache.keys().next().value;
            edgeTtsCache.delete(firstKey);
        }
        edgeTtsCache.set(cacheKey, buf);
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': buf.length });
        res.end(buf);
    });
}

// 腾讯云语音合成代理（/tts-tencent?text=...，返回 mp3 音频；密钥来自服务器端 tencent-keys.txt）
function handleTencentTtsProxy(req, res) {
    let query = '';
    const qIndex = req.url.indexOf('?');
    if (qIndex >= 0) query = req.url.slice(qIndex + 1);
    const p = parseTtsParams(new URLSearchParams(query));
    if (!p.text) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '缺少 text 参数' }));
        return;
    }
    if (!TENCENT_KEYS) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '服务器未配置腾讯云密钥：请在服务器目录 ' + __dirname + ' 创建 tencent-keys.txt（一行三个值：SecretId,SecretKey,AppID）后重启服务器；不想动服务器的话，在网页「设置 → 腾讯云语音识别」里填入密钥也能朗读' }));
        return;
    }
    tencentTtsMulti(TENCENT_KEYS, p.text, p.voiceType, p.speed, p.primaryLang, (err, audio) => sendTtsAudio(res, err, audio));
}

// 腾讯云语音合成代理（POST /tts-tencent-keyed）：网页里填的密钥随请求提交，服务器当场合成、绝不保存到磁盘
function handleTencentTtsKeyedProxy(req, res) {
    let body = '';
    req.on('data', chunk => {
        body += chunk;
        if (body.length > 200000) { body = body.slice(0, 200000); }
    });
    req.on('end', () => {
        let p = {};
        try { p = JSON.parse(body || '{}'); } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '请求体不是合法 JSON' }));
            return;
        }
        const text = String(p.text || '').trim();
        const secretId = String(p.secretId || '').trim();
        const secretKey = String(p.secretKey || '').trim();
        if (!text) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '缺少 text 参数' }));
            return;
        }
        if (!/^AKID/i.test(secretId) || secretId.length < 20) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'SecretId 格式不正确（应 AKID 开头、约 36 位）' }));
            return;
        }
        if (secretKey.length < 16) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'SecretKey 格式不正确（约 32 位）' }));
            return;
        }
        const voiceParam = parseInt(p.voice || '101001', 10);
        const voiceType = (voiceParam >= 101001 && voiceParam <= 101051) ? voiceParam : 101001;
        const speed = String(p.speed || '0');
        const langParam = parseInt(p.lang || '1', 10);
        const primaryLang = (langParam >= 1 && langParam <= 4) ? langParam : 1;
        tencentTtsMulti({ secretId: secretId, secretKey: secretKey }, text, voiceType, speed, primaryLang, (err, audio) => sendTtsAudio(res, err, audio));
    });
}

// ===== 词法分析代理（THULAC）：POST {text} → {tokens:[{w,pos,start,len}]} =====
function handlePosTag(req, res) {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 100000) req.destroy(); });
    req.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch (e) {}
        const text = String(parsed.text || '').trim().slice(0, 2000);
        if (!text) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: '缺少 text 参数' }));
            return;
        }
        posTagText(text, (err, tokens) => {
            if (err) {
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ tokens: [], error: String(err.message || err) }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ tokens }));
        });
    });
}

// ========== HTTP 服务器 ==========
const server = http.createServer((req, res) => {
    // 图片搜索代理
    if (req.url.startsWith('/search-image?')) {
        handleImageSearchProxy(req, res);
        return;
    }

    // 图片相关性检查（豆包视觉）：判断候选图片与关键词是否匹配
    if (req.url.startsWith('/check-image-relevance?')) {
        handleCheckImageRelevance(req, res);
        return;
    }

    // 腾讯云词法分析（分词 + 词性标注）
    if (req.url === '/pos-tag' && req.method === 'POST') {
        handlePosTag(req, res);
        return;
    }

    // 图片字节代理：服务器代为下载图片，规避原图防盗链
    if (req.url.startsWith('/reading-image?')) {
        handleReadingImageProxy(req, res);
        return;
    }

    // 新闻搜索代理
    if (req.url.startsWith('/search-news?')) {
        handleNewsSearchProxy(req, res);
        return;
    }

    // TTS 语音合成代理
    if (req.url.startsWith('/tts?')) {
        handleTtsProxy(req, res);
        return;
    }

    // 腾讯云语音合成代理（网页里填的密钥随请求提交，服务器不保存；必须先于 /tts-tencent 判断）
    if (req.url.startsWith('/tts-tencent-keyed') && req.method === 'POST') {
        handleTencentTtsKeyedProxy(req, res);
        return;
    }

    // 腾讯云语音合成代理（服务器端 tencent-keys.txt）
    if (req.url.startsWith('/tts-tencent')) {
        handleTencentTtsProxy(req, res);
        return;
    }

    // 腾讯云一句话识别（口语上传 mp3 → 文字，服务器端 tencent-keys.txt）
    if (req.url.startsWith('/asr-tencent') && req.method === 'POST') {
        handleTencentAsrProxy(req, res);
        return;
    }

    // 学习报告：学生一键上传 + 老师下载
    if (req.url.startsWith('/report-upload') && req.method === 'POST') {
        handleReportUpload(req, res);
        return;
    }
    if (req.url.startsWith('/reports/download')) {
        handleReportDownload(req, res);
        return;
    }
    if (req.url.startsWith('/reports')) {
        handleReportsPage(req, res);
        return;
    }

    // 纠错示例库：学生拉取（无需密码）+ 老师管理页（与报告页同密码）
    if (req.url.startsWith('/correction-examples')) {
        handleCorrectionExamplesApi(req, res);
        return;
    }
    if (req.url.startsWith('/examples-admin')) {
        let _eaU = null;
        try{ _eaU = new URL(req.url, 'http://localhost'); }catch(e){}
        if (_eaU && _eaU.searchParams.get('action')) { handleExamplesAdminAction(req, res); return; }
        handleExamplesAdminPage(req, res);
        return;
    }

    // 微软 Edge TTS 代理（服务器直连 Bing，任何浏览器都能朗读）
    if (req.url.startsWith('/tts-edge')) {
        handleEdgeTtsProxy(req, res);
        return;
    }

    // API 代理
    if (req.url === DEEPSEEK_PATH && req.method === 'POST') {
        handleProxy(req, res);
        return;
    }

    // 豆包复核代理（纠错第二意见）
    if (req.url === DOUBAO_CLIENT_PATH && req.method === 'POST') {
        handleDoubaoProxy(req, res);
        return;
    }

    // 豆包可用状态（前端决定是否发起复核）
    if (req.url === '/v1/doubao/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ available: !!(DOUBAO_CONFIG && DOUBAO_CONFIG.key && DOUBAO_CONFIG.model), model: (DOUBAO_CONFIG && DOUBAO_CONFIG.model) || '' }));
        return;
    }

    // 小红书笔记搜索代理（可选：xhs-key.txt 配置第三方数据接口 Key）
    if (req.url === '/xhs/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ available: !!(XHS_CONFIG && XHS_CONFIG.key) }));
        return;
    }
    if (req.url.startsWith('/xhs/search') && req.method === 'GET') {
        try {
            const u = new URL(req.url, 'http://localhost');
            const q = String(u.searchParams.get('q') || '').trim().slice(0, 100);
            if (!q) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '缺少 q 参数' })); return; }
            handleXhsSearch(res, q);
        } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '无效的小红书搜索请求' }));
        }
        return;
    }

    // 最新话题：从小红书取最新内容（dataxapi/everyinfra 用最新排序搜索；socialtoai 用 Trending 接口）
    if (req.url === '/xhs/hot' && req.method === 'GET') {
        const HOT_QUERIES = ['最近', '分享', '今天', '攻略'];
        const hotQ = HOT_QUERIES[Math.floor(Date.now() / 86400000) % HOT_QUERIES.length];
        handleXhsSearch(res, hotQ, true, 'hot');
        return;
    }

    // 免费新闻热榜聚合：抖音 / 微博 / B站 / 百度（小红书接口欠费/不可用时的兜底）
    if (req.url === '/news-hot' && req.method === 'GET') {
        handleNewsHot(res);
        return;
    }

    // Groq 语音转文字代理
    if (req.url === GROQ_CLIENT_PATH && req.method === 'POST') {
        handleGroqProxy(req, res);
        return;
    }

    // 健康检查
    if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', key_configured: !!API_KEY, groq_key_configured: !!GROQ_API_KEY, tencent_tts_configured: !!TENCENT_KEYS, doubao_configured: !!(DOUBAO_CONFIG && DOUBAO_CONFIG.key && DOUBAO_CONFIG.model) }));
        return;
    }

    // 重载 API Key（也重载腾讯云密钥：新建 tencent-keys.txt 后无需重启服务器）
    if (req.url === '/reload-key' && req.method === 'POST') {
        API_KEY = loadApiKey();
        GROQ_API_KEY = loadGroqKey();
        TENCENT_KEYS = loadTencentKeys();
        DOUBAO_CONFIG = loadDoubaoConfig();
        XHS_CONFIG = loadXhsConfig();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', key_configured: !!API_KEY, groq_key_configured: !!GROQ_API_KEY, tencent_tts_configured: !!TENCENT_KEYS, doubao_configured: !!(DOUBAO_CONFIG && DOUBAO_CONFIG.key && DOUBAO_CONFIG.model), xhs_configured: !!(XHS_CONFIG && XHS_CONFIG.key) }));
        console.log('[Server] 密钥已重载：DeepSeek ' + (API_KEY ? '有效' : '未配置') + '，Groq ' + (GROQ_API_KEY ? '有效' : '未配置') + '，腾讯云语音 ' + (TENCENT_KEYS ? '有效' : '未配置') + '，豆包 ' + (DOUBAO_CONFIG && DOUBAO_CONFIG.key ? '有效' : '未配置') + '，小红书 ' + (XHS_CONFIG && XHS_CONFIG.key ? '有效' : '未配置'));
        return;
    }

    // 静态文件
    serveStatic(req, res);
});

// ===== 腾讯云实时语音识别 WebSocket 中转（/asr-ws）：学生浏览器 → 服务器 → 腾讯云，密钥只在服务器端 =====
function buildTencentAsrUrl(keys) {
    const host = 'asr.cloud.tencent.com';
    const ts = Math.floor(Date.now() / 1000);
    const params = {
        secretid: keys.secretId,
        timestamp: String(ts),
        expired: String(ts + 300),
        nonce: String(Math.floor(Math.random() * 1000000000)),
        voice_id: 'hsk' + Date.now() + Math.random().toString(36).slice(2, 8),
        engine_model_type: '16k_zh',
        voice_format: '1',
        needvad: '0',
        filter_dirty: '0',
        filter_modal: '0',
        filter_punc: '0',
        convert_num_mode: '1',
        word_info: '0'
    };
    const sorted = Object.keys(params).sort();
    const signStr = host + '/asr/v2/' + String(keys.appId) + '?' + sorted.map(k => k + '=' + params[k]).join('&');
    const sig = crypto.createHmac('sha1', keys.secretKey).update(signStr).digest('base64');
    const query = sorted.map(k => k + '=' + encodeURIComponent(params[k])).join('&') + '&signature=' + encodeURIComponent(sig);
    return 'wss://' + host + '/asr/v2/' + encodeURIComponent(String(keys.appId)) + '?' + query;
}
if (WebSocketServer) {
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
        if (!req.url || !req.url.startsWith('/asr-ws')) return;
        if (!TENCENT_KEYS || !TENCENT_KEYS.appId) {
            socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
            socket.destroy();
            return;
        }
        const upstream = new (require('ws'))(buildTencentAsrUrl(TENCENT_KEYS));
        let down = null;
        upstream.on('open', () => {
            wss.handleUpgrade(req, socket, head, (ws) => {
                down = ws;
                ws.on('message', (data, isBinary) => {
                    if (upstream.readyState === 1) { try{ upstream.send(data, { binary: isBinary }); }catch(e){} }
                });
                ws.on('close', () => { try{ upstream.close(); }catch(e){} });
                ws.on('error', () => { try{ upstream.close(); }catch(e){} });
            });
        });
        upstream.on('message', (data, isBinary) => {
            if (down && down.readyState === 1) { try{ down.send(data, { binary: isBinary }); }catch(e){} }
        });
        upstream.on('close', () => { if (down) { try{ down.close(); }catch(e){} } });
        upstream.on('error', (err) => {
            console.error('[ASR relay] 上游错误:', err.message);
            if (!down) { socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); socket.destroy(); }
            else { try{ down.close(); }catch(e){} }
        });
    });
}

server.listen(PORT, () => {
    console.log('='.repeat(55));
    console.log('  🎓 HSK 语法助手 · 一体化服务器');
    console.log('  📡 地址: http://localhost:' + PORT);
    console.log('  🔑 DeepSeek API Key: ' + (API_KEY ? '已配置 ✓' : '❌ 未配置！'));
    console.log('  🎙️ Groq API Key: ' + (GROQ_API_KEY ? '已配置 ✓' : '❌ 未配置（语音转文字不可用）'));
    console.log('  🔊 腾讯云语音合成 Key: ' + (TENCENT_KEYS ? '已配置 ✓' : '未配置（网页设置里填的密钥仍可朗读；或创建 tencent-keys.txt 后 POST /reload-key）'));
    console.log('  💡 浏览器打开 http://localhost:' + PORT + ' 即可使用');
    const lans = getLanIps();
    for(const ip of lans) console.log('  🌐 局域网（学生连同一 WiFi）: http://' + ip + ':' + PORT);
    console.log('='.repeat(55));
});
