// ============================================================================
// trtc-ai.js — 腾讯云 TRTC「AI 实时对话」服务端封装（Node）
//
// 能力：
//   1. TC3-HMAC-SHA256 签名，调用 TRTC 云 API：
//      StartAIConversation   开始 AI 对话任务（ASR + LLM + TTS 全托管）
//      ControlAIConversation 控制任务（服务端播报 / 主动提问）
//      StopAIConversation    停止任务
//      DescribeAIConversation 查询任务状态
//   2. 生成 TRTC UserSig（客户端进房用，官方 v2 算法）
//   3. 组装 LLMConfig / TTSConfig：大模型接 DeepSeek（OpenAI 兼容），
//      TTS 复用你已有的腾讯云语音合成密钥（tencent-keys.txt）
//
// 官方文档：
//   StartAIConversation  https://cloud.tencent.com/document/product/647/108514
//   ControlAIConversation https://cloud.tencent.com/document/product/647/109408
//   StopAIConversation    https://cloud.tencent.com/document/product/647/108513
//   UserSig 算法          https://cloud.tencent.com/document/product/647/17275
//
// 注意：密钥只在本模块内使用，绝不打印。
// ============================================================================
'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const https = require('https');
const fs = require('fs');
const path = require('path');

const TRTC_API_HOST = 'trtc.tencentcloudapi.com';
const TRTC_SERVICE = 'trtc';
const TRTC_VERSION = '2019-07-22';

// ---------------------------------------------------------------- 通用工具

function sha256Hex(s) {
    return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function hmacSha256(key, msg) {
    return crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
}

function firstNonEmptyLine(file) {
    try {
        const text = fs.readFileSync(file, 'utf8');
        return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#')) ?? null;
    } catch (e) {
        return null;
    }
}

function nonCommentLines(file) {
    try {
        const text = fs.readFileSync(file, 'utf8');
        return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    } catch (e) {
        return [];
    }
}

// ---------------------------------------------------------------- 配置加载

/**
 * 加载 TRTC 配置。
 * 顺序：digital-human/trtc-config.txt（第1行 SDKAppID、第2行 SecretId、第3行 SecretKey、
 *       第4行 地域、第5行 TTS 音色 VoiceType）→ 环境变量。
 * TTS 复用项目根目录 tencent-keys.txt（SecretId,SecretKey,AppID）。
 * LLM 复用项目根目录 api-key.txt（第一行）。
 */
function loadConfig() {
    const cfgFile = path.join(__dirname, 'trtc-config.txt');
    const lines = nonCommentLines(cfgFile);
    const ttsKeysFile = path.join(__dirname, '..', 'tencent-keys.txt');
    const ttsParts = nonCommentLines(ttsKeysFile)[0]?.split(',') ?? [];
    const llmKeyFile = path.join(__dirname, '..', 'api-key.txt');
    const teacherPromptFile = path.join(__dirname, 'teacher-prompt.txt');

    const config = {
        sdkAppId: lines[0] ?? process.env.TRTC_SDKAPPID ?? null,
        secretId: lines[1] ?? process.env.TRTC_SECRETID ?? null,
        secretKey: lines[2] ?? process.env.TRTC_SECRETKEY ?? null,
        region: lines[3] ?? process.env.TRTC_REGION ?? 'ap-guangzhou',
        ttsVoiceType: Number(lines[4] ?? process.env.TRTC_VOICETYPE ?? 101001),
        tts: {
            appId: ttsParts[2]?.trim() || process.env.TENCENT_APPID || null,
            secretId: ttsParts[0]?.trim() || process.env.TENCENT_SECRETID || null,
            secretKey: ttsParts[1]?.trim() || process.env.TENCENT_SECRETKEY || null
        },
        llm: {
            apiKey: firstNonEmptyLine(llmKeyFile) || process.env.DEEPSEEK_API_KEY || null,
            apiUrl: process.env.TRTC_LLM_URL || 'https://api.deepseek.com/v1/chat/completions',
            model: process.env.TRTC_LLM_MODEL || 'deepseek-chat'
        },
        teacherPrompt: null,
        // 真人数字人（腾讯云数智人，AvatarConfig 需提工单加白）
        avatar: {
            appkey: lines[5] || process.env.AVATAR_APPKEY || null,
            accessToken: lines[6] || process.env.AVATAR_ACCESSTOKEN || null,
            assetVirtualmanKey: lines[7] || process.env.AVATAR_VIRTUALMANKEY || null,
            userId: lines[8] || process.env.AVATAR_USERID || 'avatar-teacher-001',
            driverType: Number(lines[9] || process.env.AVATAR_DRIVERTYPE || 3) // 3=音频驱动（原声），1=纯文本驱动
        }
    };
    try {
        const prompt = fs.readFileSync(teacherPromptFile, 'utf8').trim();
        if (prompt) config.teacherPrompt = prompt;
    } catch (e) { /* 使用默认提示词 */ }

    config.avatar.enabled = Boolean(config.avatar.appkey && config.avatar.accessToken && config.avatar.assetVirtualmanKey);
    config.ready = Boolean(config.sdkAppId && config.secretId && config.secretKey);
    config.ttsReady = Boolean(config.tts.appId && config.tts.secretId && config.tts.secretKey);
    config.llmReady = Boolean(config.llm.apiKey);
    return config;
}

/** 默认汉语口语陪练老师提示词（可被 teacher-prompt.txt 覆盖） */
const DEFAULT_TEACHER_PROMPT = [
    '你是"小语"，一位耐心、热情的国际中文教育老师，正在用语音和一个中文学习者进行口语陪练。',
    '规则：',
    '1. 全程用中文交流；根据学生水平自动调整用词难度，句子短而自然，口语化；',
    '2. 每次只问一个问题或只表达一个意思，等学生回答后再继续；',
    '3. 学生说错时，先肯定，再温和地给出正确说法，并让他跟读一遍；',
    '4. 主动围绕当前话题追问，保持对话进行；学生卡住时给出提示或选择；',
    '5. 开始对话时先简短打招呼并问学生今天想聊什么；',
    '6. 不要说自己是AI或机器人。'
].join('\n');

// ---------------------------------------------------------------- UserSig

/**
 * 生成 TRTC UserSig（v2 算法，与官方一致）。
 * @param {number|string} sdkAppId
 * @param {string} userId
 * @param {string} secretKey
 * @param {number} expireSec 有效期（秒），默认 180 天
 */
function genUserSig(sdkAppId, userId, secretKey, expireSec = 86400 * 180) {
    const now = Math.floor(Date.now() / 1000);
    const sigDoc = {
        'TLS.ver': '2.0',
        'TLS.identifier': String(userId),
        'TLS.sdkappid': Number(sdkAppId),
        'TLS.expire': expireSec,
        'TLS.time': now
    };
    const base64Doc = Buffer.from(zlib.deflateSync(Buffer.from(JSON.stringify(sigDoc)))).toString('base64');
    const sig = crypto.createHmac('sha256', secretKey).update(base64Doc).digest('base64');
    const full = {
        'TLS.ver': '2.0',
        'TLS.identifier': String(userId),
        'TLS.sdkappid': Number(sdkAppId),
        'TLS.expire': expireSec,
        'TLS.time': now,
        'TLS.sig': sig
    };
    return Buffer.from(zlib.deflateSync(Buffer.from(JSON.stringify(full)))).toString('base64');
}

// ---------------------------------------------------------------- TC3 签名调用

/**
 * 调用 TRTC 云 API（TC3-HMAC-SHA256）。
 * @param {string} action 接口名，如 StartAIConversation
 * @param {object} params 接口参数
 * @param {object} config loadConfig() 的结果
 * @returns {Promise<object>} Response 对象
 */
function callTRTC(action, params, config) {
    if (!config.ready) {
        return Promise.reject(new Error('TRTC 未配置：请创建 digital-human/trtc-config.txt（SDKAppID、SecretId、SecretKey）'));
    }
    const host = TRTC_API_HOST;
    const payload = JSON.stringify(params);
    const timestamp = Math.floor(Date.now() / 1000);
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10);

    const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`;
    const signedHeaders = 'content-type;host;x-tc-action';
    const hashedPayload = sha256Hex(payload);
    const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${hashedPayload}`;
    const credentialScope = `${date}/${TRTC_SERVICE}/tc3_request`;
    const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

    const secretDate = hmacSha256(`TC3${config.secretKey}`, date);
    const secretService = hmacSha256(secretDate, TRTC_SERVICE);
    const secretSigning = hmacSha256(secretService, 'tc3_request');
    const signature = hmacSha256(secretSigning, stringToSign).toString('hex');
    const authorization =
        `TC3-HMAC-SHA256 Credential=${config.secretId}/${credentialScope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const body = Buffer.from(payload, 'utf8');
    return new Promise((resolve, reject) => {
        const req = https.request({
            host,
            path: '/',
            method: 'POST',
            headers: {
                'Authorization': authorization,
                'Content-Type': 'application/json; charset=utf-8',
                'Host': host,
                'X-TC-Action': action,
                'X-TC-Version': TRTC_VERSION,
                'X-TC-Timestamp': String(timestamp),
                'X-TC-Region': config.region || 'ap-guangzhou'
            }
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                let data;
                try {
                    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                } catch (e) {
                    reject(new Error(`TRTC API 响应解析失败（HTTP ${res.statusCode}）`));
                    return;
                }
                if (data.Response && data.Response.Error) {
                    reject(new Error(`TRTC API 错误 [${data.Response.Error.Code}] ${data.Response.Error.Message}`));
                    return;
                }
                resolve(data.Response ?? data);
            });
        });
        req.on('error', (e) => reject(new Error(`TRTC API 请求失败：${e.message}`)));
        req.setTimeout(15000, () => { req.destroy(new Error('TRTC API 请求超时')); });
        req.write(body);
        req.end();
    });
}

// ---------------------------------------------------------------- AI 对话接口

/**
 * 组装 LLMConfig（OpenAI 兼容，接 DeepSeek）。
 */
function buildLLMConfig(config, systemPrompt) {
    return JSON.stringify({
        LLMType: 'openai',
        Model: config.llm.model,
        APIKey: config.llm.apiKey,
        APIUrl: config.llm.apiUrl,
        History: 12,
        HistoryMode: 1,
        Streaming: true,
        SystemPrompt: systemPrompt || DEFAULT_TEACHER_PROMPT
    });
}

/**
 * 组装 TTSConfig（复用腾讯云语音合成：TTSType=tencent）。
 */
function buildTTSConfig(config) {
    return JSON.stringify({
        TTSType: 'tencent',
        AppId: Number(config.tts.appId),
        SecretId: config.tts.secretId,
        SecretKey: config.tts.secretKey,
        VoiceType: config.ttsVoiceType,
        Speed: 1.0,
        Volume: 1.0,
        Codec: 'pcm',
        SampleRate: 16000
    });
}

/**
 * 组装 AvatarConfig（真人数字人，JSON 字符串）。
 * 字段与官方文档一致：AvatarType=tencent、Appkey、AccessToken、
 * AssetVirtualmanKey、AvatarUserID、DriverType（3=音频驱动）、AvatarUserSig。
 * 注意：AvatarConfig 需要控制台开通数智人并向腾讯提工单加白后才能生效。
 */
function buildAvatarConfig(config) {
    if (!config.avatar?.enabled || !config.ready) return null;
    const avatar = config.avatar;
    return JSON.stringify({
        AvatarType: 'tencent',
        Appkey: avatar.appkey,
        AccessToken: avatar.accessToken,
        AssetVirtualmanKey: avatar.assetVirtualmanKey,
        AvatarUserID: avatar.userId,
        DriverType: avatar.driverType,
        AvatarUserSig: genUserSig(config.sdkAppId, avatar.userId, config.secretKey)
    });
}

/**
 * 开始 AI 对话任务。
 * @param {object} opts
 * @param {string} opts.roomId       房间号（字符串房间请同时传 roomIdType:1）
 * @param {string} opts.userId       进房的学生 userId
 * @param {object} config            loadConfig() 结果
 * @param {object} extra             { roomIdType, targetUserId, maxIdleTime, sttLanguage, systemPrompt }
 * @returns {Promise<string>} TaskId
 */
async function startAIConversation(opts, config, extra = {}) {
    if (!config.ready) {
        throw new Error('TRTC 未配置：请创建 digital-human/trtc-config.txt（SDKAppID、SecretId、SecretKey）');
    }
    if (!config.llmReady) {
        throw new Error('LLM 未配置：项目根目录缺少 api-key.txt（DeepSeek Key）');
    }
    if (!config.ttsReady) {
        throw new Error('TTS 未配置：项目根目录缺少 tencent-keys.txt（SecretId,SecretKey,AppID）');
    }
    const agentUserId = `ai-teacher-${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
    const roomIdType = extra.roomIdType ?? 1; // 默认字符串房间
    const params = {
        SdkAppId: Number(config.sdkAppId),
        RoomId: String(opts.roomId),
        RoomIdType: roomIdType,
        AgentConfig: {
            UserId: agentUserId,
            UserSig: genUserSig(config.sdkAppId, agentUserId, config.secretKey),
            MaxIdleTime: extra.maxIdleTime ?? 300
        },
        STTConfig: { Language: extra.sttLanguage ?? 'zh' },
        LLMConfig: buildLLMConfig(config, extra.systemPrompt ?? config.teacherPrompt),
        TTSConfig: buildTTSConfig(config)
    };
    const avatarConfig = buildAvatarConfig(config);
    if (avatarConfig) params.AvatarConfig = avatarConfig;
    if (opts.userId) params.AgentConfig.TargetUserId = String(opts.userId);
    if (opts.sessionId) params.SessionId = String(opts.sessionId);

    const res = await callTRTC('StartAIConversation', params, config);
    if (!res.TaskId) throw new Error('StartAIConversation 未返回 TaskId');
    return { taskId: res.TaskId, agentUserId, roomIdType, avatarEnabled: Boolean(avatarConfig) };
}

/** 服务端让 AI 播报一段文本（如开场白） */
async function pushText(taskId, text, config, interrupt = true) {
    const params = {
        TaskId: taskId,
        Command: 'ServerPushText',
        ServerPushText: { Text: text, Interrupt: interrupt }
    };
    return callTRTC('ControlAIConversation', params, config);
}

/** 服务端主动触发一次大模型对话 */
async function invokeLLM(taskId, content, config) {
    const params = {
        TaskId: taskId,
        Command: 'InvokeLLM',
        InvokeLLM: { Content: content }
    };
    return callTRTC('ControlAIConversation', params, config);
}

/** 停止 AI 对话任务 */
async function stopAIConversation(taskId, config) {
    return callTRTC('StopAIConversation', { TaskId: taskId }, config);
}

/** 查询任务状态 */
async function describeAIConversation(taskId, config) {
    return callTRTC('DescribeAIConversation', { TaskId: taskId }, config);
}

module.exports = {
    loadConfig,
    genUserSig,
    callTRTC,
    buildLLMConfig,
    buildTTSConfig,
    buildAvatarConfig,
    startAIConversation,
    pushText,
    invokeLLM,
    stopAIConversation,
    describeAIConversation,
    DEFAULT_TEACHER_PROMPT
};
