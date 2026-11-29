// ============================================================================
// digital-human/server.js — 腾讯云 TRTC「AI 实时对话」+ 数字人口语陪练服务器
//
// 启动：node digital-human/server.js
// 页面：http://localhost:3002/（AI 实时口语陪练）
//
// 依赖配置（缺一不可，缺哪个 /api/status 会提示）：
//   1. digital-human/trtc-config.txt   （TRTC SDKAppID / SecretId / SecretKey / 地域 / 音色）
//   2. 项目根目录 tencent-keys.txt     （腾讯云语音合成 SecretId,SecretKey,AppID）
//   3. 项目根目录 api-key.txt          （DeepSeek Key，AI 老师的大脑）
//   4. digital-human/teacher-prompt.txt（可选，覆盖默认汉语老师提示词）
//
// API：
//   GET  /api/status          配置状态（密钥只显示"已配置/未配置"，不显示内容）
//   POST /api/user-sig        { userId } → { sdkAppId, userId, userSig } 学生进房用
//   POST /api/start           { roomId, userId } → { taskId } 启动 AI 老师
//   POST /api/push            { taskId, text } 让老师说一句话
//   POST /api/invoke          { taskId, content } 服务端触发一轮大模型对话
//   POST /api/stop            { taskId } 停止对话
//   POST /api/describe        { taskId } 查询状态
//   POST /api/reload          重新加载配置
//
// 上线前注意：
//   - 控制台需要：实时音视频 TRTC 应用（领免费 1 万分钟包）→ 开通「AI 实时对话」能力；
//   - 语音识别用量需要「AI 智能识别套餐包」（有 50 元体验包）；
//   - 数字人画面（AvatarConfig）需提工单加白，暂未启用，页面上留了视频位。
// ============================================================================
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const trtc = require('./trtc-ai.js');

const PORT = process.env.PORT || 3002;
const ROOT = __dirname;

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon'
};

let config = trtc.loadConfig();

// ---------------------------------------------------------------- HTTP 工具

function sendJson(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (c) => {
            size += c.length;
            if (size > 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            try {
                resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
            } catch (e) {
                reject(new Error('请求体不是合法 JSON'));
            }
        });
        req.on('error', reject);
    });
}

function maskKey(k) {
    if (!k) return null;
    if (k.length <= 6) return '******';
    return k.slice(0, 3) + '****' + k.slice(-3);
}

// ---------------------------------------------------------------- 静态文件

function serveStatic(req, res, filePath) {
    // /live2d/* 和 /vendor/* 从项目根目录提供（复用主站资源）
    let base = ROOT;
    if (filePath.startsWith('/live2d/') || filePath.startsWith('/vendor/')) {
        base = path.join(__dirname, '..');
    }
    const fullPath = path.join(base, path.normalize(filePath).replace(/^([.][.][\\/])+/, ''));
    if (!fullPath.startsWith(base)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }
    fs.readFile(fullPath, (err, data) => {
        if (err) {
            res.writeHead(404);
            res.end('Not Found: ' + filePath);
            return;
        }
        const ext = path.extname(fullPath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        res.end(data);
    });
}

// ---------------------------------------------------------------- API 路由

async function handleApi(req, res, pathname) {
    let body;
    try {
        body = await readBody(req);
    } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
        return;
    }

    try {
        if (pathname === '/api/status') {
            sendJson(res, 200, {
                ok: true,
                ready: config.ready && config.llmReady && config.ttsReady,
                trtc: { ready: config.ready, sdkAppId: config.sdkAppId ? maskKey(String(config.sdkAppId)) : null, region: config.region },
                tts: { ready: config.ttsReady, voiceType: config.ttsVoiceType },
                llm: { ready: config.llmReady, model: config.llm.model },
                prompt: config.teacherPrompt ? '自定义 teacher-prompt.txt' : '默认汉语老师提示词',
                avatar: config.avatar.enabled
                    ? { enabled: true, userId: config.avatar.userId, driverType: config.avatar.driverType, note: '已配置 ✓（需腾讯侧加白 AvatarConfig 后生效）' }
                    : { enabled: false, note: '未配置：trtc-config.txt 第 6~9 行填数智人 Appkey/AccessToken/AssetVirtualmanKey 后启用' }
            });
            return;
        }

        if (pathname === '/api/reload') {
            config = trtc.loadConfig();
            sendJson(res, 200, { ok: true, ready: config.ready && config.llmReady && config.ttsReady });
            return;
        }

        if (pathname === '/api/user-sig') {
            if (!config.ready) {
                sendJson(res, 400, { ok: false, error: 'TRTC 未配置：请创建 digital-human/trtc-config.txt（SDKAppID、SecretId、SecretKey）' });
                return;
            }
            const userId = String(body.userId || `student-${Date.now().toString(36)}`);
            const userSig = trtc.genUserSig(config.sdkAppId, userId, config.secretKey);
            sendJson(res, 200, { ok: true, sdkAppId: Number(config.sdkAppId), userId, userSig, region: config.region });
            return;
        }

        if (pathname === '/api/start') {
            const roomId = String(body.roomId || '').trim();
            const userId = String(body.userId || '').trim();
            if (!roomId) {
                sendJson(res, 400, { ok: false, error: '缺少 roomId' });
                return;
            }
            const result = await trtc.startAIConversation({ roomId, userId }, config, {
                roomIdType: body.roomIdType ?? 1,
                systemPrompt: body.systemPrompt || undefined,
                sttLanguage: body.sttLanguage || 'zh'
            });
            sendJson(res, 200, { ok: true, ...result });
            return;
        }

        if (pathname === '/api/push') {
            if (!body.taskId || !String(body.text || '').trim()) {
                sendJson(res, 400, { ok: false, error: '缺少 taskId 或 text' });
                return;
            }
            await trtc.pushText(String(body.taskId), String(body.text), config, body.interrupt !== false);
            sendJson(res, 200, { ok: true });
            return;
        }

        if (pathname === '/api/invoke') {
            if (!body.taskId || !String(body.content || '').trim()) {
                sendJson(res, 400, { ok: false, error: '缺少 taskId 或 content' });
                return;
            }
            await trtc.invokeLLM(String(body.taskId), String(body.content), config);
            sendJson(res, 200, { ok: true });
            return;
        }

        if (pathname === '/api/stop') {
            if (!body.taskId) {
                sendJson(res, 400, { ok: false, error: '缺少 taskId' });
                return;
            }
            await trtc.stopAIConversation(String(body.taskId), config);
            sendJson(res, 200, { ok: true });
            return;
        }

        if (pathname === '/api/describe') {
            if (!body.taskId) {
                sendJson(res, 400, { ok: false, error: '缺少 taskId' });
                return;
            }
            const data = await trtc.describeAIConversation(String(body.taskId), config);
            sendJson(res, 200, { ok: true, data });
            return;
        }

        sendJson(res, 404, { ok: false, error: '未知接口：' + pathname });
    } catch (e) {
        sendJson(res, 500, { ok: false, error: e.message });
    }
}

// ---------------------------------------------------------------- 主服务

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = decodeURIComponent(url.pathname);

    if (pathname.startsWith('/api/')) {
        handleApi(req, res, pathname);
        return;
    }

    let filePath = pathname === '/' ? '/ai-chat.html' : pathname;
    if (filePath.endsWith('/')) filePath += 'ai-chat.html';
    serveStatic(req, res, filePath);
});

server.listen(PORT, () => {
    console.log('============================================================');
    console.log('  数字人 · AI 口语陪练服务器已启动');
    console.log(`  页面: http://localhost:${PORT}/`);
    console.log('------------------------------------------------------------');
    console.log('  TRTC    : ' + (config.ready ? `已配置 ✓ (SDKAppID ${maskKey(String(config.sdkAppId))})` : '未配置 ✗ 需要 digital-human/trtc-config.txt'));
    console.log('  TTS 音色: ' + (config.ttsReady ? `已配置 ✓ (VoiceType ${config.ttsVoiceType})` : '未配置 ✗ 需要根目录 tencent-keys.txt'));
    console.log('  LLM     : ' + (config.llmReady ? `已配置 ✓ (${config.llm.model})` : '未配置 ✗ 需要根目录 api-key.txt'));
    console.log('  提示词  : ' + (config.teacherPrompt ? 'teacher-prompt.txt' : '默认汉语老师'));
    console.log('  数字人画面: ' + (config.avatar.enabled ? `已配置 ✓ (${config.avatar.userId}, DriverType ${config.avatar.driverType})` : '未配置（trtc-config.txt 第 6~9 行）'));
    console.log('  注意: AvatarConfig 需要腾讯侧加白后才会生效（控制台提工单）');
    console.log('============================================================');
});
