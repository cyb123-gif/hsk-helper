// ============================================================================
// collocation-generate.js — 调用 DeepSeek / 豆包生成课文搭配初稿 CLI（Node）
//
// 用法：
//   node collocation-generate.js <输入.json> [选项]
//
// 输入文件格式（与 sample-input.json 一致）：
//   { "lesson": { "text": "课文原文", ... }, "words": [ { "word": "词", "hskLevel": 4,
//     "senses": [ { "partOfSpeech": "v.", "chineseDef": "释义" } ] }, ... ] }
//
// 选项：
//   --provider deepseek|doubao   模型提供商（默认 deepseek）
//   --api-key KEY                 API Key（优先级最高）
//   --model MODEL                 模型名（豆包=方舟模型/接入点 ID）
//   --base-url URL                API 基础地址（覆盖默认值）
//   --temperature 0.3             采样温度（默认 0.3）
//   --out 输出.json               输出文件（默认 输出-<输入名>-<provider>.json）
//   --no-json-mode                不传 response_format，事后从文本中提取 JSON
//   --dry-run                     只生成提示词文件、不调用 API（先检查提示词效果）
//
// API Key 读取顺序：--api-key > 环境变量 > 项目根目录密钥文件
//   DeepSeek: 环境变量 DEEPSEEK_API_KEY 或 ../api-key.txt（第一行）
//   豆包:     环境变量 ARK_API_KEY 或 ../doubao-key.txt（第一行 key、第二行模型/接入点 ID）
//   脚本只读取、绝不打印密钥内容。
//
// 默认地址/模型：
//   deepseek: https://api.deepseek.com       模型 deepseek-chat
//   doubao : https://ark.cn-beijing.volces.com/api/v3  模型需 --model 或密钥文件第二行
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');

const TEMPLATE_FILE = path.join(__dirname, 'prompt-template.md');

// ---------------------------------------------------------------- 参数解析
function parseArgs(argv) {
    const args = {
        files: [], provider: 'deepseek', apiKey: null, model: null,
        baseUrl: null, temperature: 0.3, out: null, noJsonMode: false, dryRun: false
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--provider') args.provider = argv[++i];
        else if (a.startsWith('--provider=')) args.provider = a.slice(11);
        else if (a === '--api-key') args.apiKey = argv[++i];
        else if (a.startsWith('--api-key=')) args.apiKey = a.slice(10);
        else if (a === '--model') args.model = argv[++i];
        else if (a.startsWith('--model=')) args.model = a.slice(8);
        else if (a === '--base-url') args.baseUrl = argv[++i];
        else if (a.startsWith('--base-url=')) args.baseUrl = a.slice(11);
        else if (a === '--temperature') args.temperature = Number(argv[++i]);
        else if (a.startsWith('--temperature=')) args.temperature = Number(a.slice(14));
        else if (a === '--out') args.out = argv[++i];
        else if (a.startsWith('--out=')) args.out = a.slice(6);
        else if (a === '--no-json-mode') args.noJsonMode = true;
        else if (a === '--dry-run') args.dryRun = true;
        else if (a.startsWith('-')) { console.error(`未知参数：${a}`); process.exit(2); }
        else args.files.push(a);
    }
    if (!['deepseek', 'doubao'].includes(args.provider)) {
        console.error(`--provider 只支持 deepseek / doubao，收到：${args.provider}`);
        process.exit(2);
    }
    return args;
}

// ---------------------------------------------------------------- 密钥读取（只读不打印）
function firstNonEmptyLine(file) {
    try {
        const text = fs.readFileSync(file, 'utf8');
        return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l) ?? null;
    } catch (e) {
        return null;
    }
}

function resolveCredentials(args) {
    if (args.provider === 'deepseek') {
        const key = args.apiKey || process.env.DEEPSEEK_API_KEY || firstNonEmptyLine(path.join(__dirname, '..', 'api-key.txt'));
        return { key, baseUrl: args.baseUrl || 'https://api.deepseek.com', model: args.model || 'deepseek-chat' };
    }
    // doubao（火山方舟，OpenAI 兼容）
    const keyFile = path.join(__dirname, '..', 'doubao-key.txt');
    const fileText = (() => {
        try { return fs.readFileSync(keyFile, 'utf8'); } catch (e) { return ''; }
    })();
    const lines = fileText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const key = args.apiKey || process.env.ARK_API_KEY || lines[0] || null;
    const model = args.model || process.env.ARK_MODEL || lines[1] || null;
    return { key, baseUrl: args.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3', model };
}

// ---------------------------------------------------------------- 提示词组装
function buildPrompt(data) {
    const template = fs.readFileSync(TEMPLATE_FILE, 'utf8');
    const lessonText = typeof data?.lesson?.text === 'string' ? data.lesson.text : '';
    const words = Array.isArray(data?.words) ? data.words : [];
    if (!lessonText.trim()) {
        console.error('输入文件缺少 lesson.text（课文原文）。');
        process.exit(2);
    }
    if (words.length === 0) {
        console.error('输入文件缺少 words（生词表）。');
        process.exit(2);
    }
    const wordsJson = JSON.stringify(words, null, 2);
    return template
        .replaceAll('{{LESSON_TEXT}}', lessonText)
        .replaceAll('{{WORDS_JSON}}', wordsJson);
}

// ---------------------------------------------------------------- JSON 提取（模型不听话时兜底）
function extractJsonObject(text) {
    const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
        return { data: JSON.parse(trimmed), raw: text };
    } catch (e) { /* 继续尝试从文本中截取 */ }
    const start = trimmed.indexOf('{');
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let esc = false;
    for (let i = start; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') { inString = !inString; continue; }
        if (inString) continue;
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) {
                try {
                    return { data: JSON.parse(trimmed.slice(start, i + 1)), raw: text };
                } catch (e) {
                    return null;
                }
            }
        }
    }
    return null;
}

// ---------------------------------------------------------------- API 调用
async function callApi(cred, prompt, temperature, noJsonMode) {
    const body = {
        model: cred.model,
        messages: [{ role: 'user', content: prompt }],
        temperature
    };
    if (!noJsonMode) body.response_format = { type: 'json_object' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 300000);
    let res;
    try {
        res = await fetch(`${cred.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${cred.key}`
            },
            body: JSON.stringify(body),
            signal: controller.signal
        });
    } catch (e) {
        clearTimeout(timer);
        console.error(`请求失败：${e.name === 'AbortError' ? '超时（300 秒）' : e.message}`);
        process.exit(1);
    }
    clearTimeout(timer);

    const text = await res.text();
    if (!res.ok) {
        let hint = text;
        try { hint = JSON.parse(text)?.error?.message ?? text; } catch (e) {}
        console.error(`API 返回 ${res.status}：${String(hint).slice(0, 300)}`);
        console.error('请检查 --api-key / 环境变量 / 密钥文件（脚本不会打印你的密钥）。');
        process.exit(1);
    }
    let payload;
    try {
        payload = JSON.parse(text);
    } catch (e) {
        console.error(`API 响应不是 JSON：${text.slice(0, 200)}`);
        process.exit(1);
    }
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
        console.error('API 响应缺少 choices[0].message.content。');
        process.exit(1);
    }
    const usage = payload?.usage ?? null;
    return { content, usage };
}

// ---------------------------------------------------------------- 主流程
async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.files.length === 0) {
        console.log('用法：node collocation-generate.js <输入.json> [--provider deepseek|doubao] [--model 模型] [--dry-run]');
        process.exit(2);
    }
    const inputFile = args.files[0];
    let data;
    try {
        data = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    } catch (e) {
        console.error(`无法读取/解析输入文件 ${inputFile}：${e.message}`);
        process.exit(2);
    }
    const prompt = buildPrompt(data);

    const inputBase = path.basename(inputFile).replace(/\.json$/i, '');
    if (args.dryRun) {
        const promptFile = path.join(path.dirname(inputFile), `提示词-${inputBase}.txt`);
        fs.writeFileSync(promptFile, prompt, 'utf8');
        console.log(`[dry-run] 未调用 API。提示词已写入：${promptFile}`);
        console.log(`[dry-run] 提示词长度：${prompt.length} 字符，生词 ${data.words.length} 个。`);
        return;
    }

    const cred = resolveCredentials(args);
    if (!cred.key) {
        console.error(`未找到 ${args.provider} 的 API Key。请用 --api-key 指定，或检查环境变量/密钥文件。`);
        process.exit(2);
    }
    if (!cred.model) {
        console.error('豆包需要指定模型/接入点 ID：--model <ID>，或在 doubao-key.txt 第二行提供。');
        process.exit(2);
    }

    console.log(`调用 ${args.provider}（${cred.model}）生成搭配初稿……`);
    const { content, usage } = await callApi(cred, prompt, args.temperature, args.noJsonMode);
    const parsed = extractJsonObject(content);
    if (!parsed) {
        console.error('无法从模型输出中提取 JSON 对象。原始输出已保留在 输出-*.raw.txt。');
        const rawFile = path.join(path.dirname(inputFile), `输出-${inputBase}-${args.provider}.raw.txt`);
        fs.writeFileSync(rawFile, content, 'utf8');
        process.exit(1);
    }
    // 确保输出带 lesson 信息（模型偶尔省略）
    if (!parsed.data.lesson || typeof parsed.data.lesson !== 'object') {
        parsed.data.lesson = data.lesson ?? {};
    }

    const outFile = args.out || path.join(path.dirname(inputFile), `输出-${inputBase}-${args.provider}.json`);
    fs.writeFileSync(outFile, JSON.stringify(parsed.data, null, 2), 'utf8');
    console.log(`完成。结果已写入：${outFile}`);
    if (usage) {
        const tokens = `prompt ${usage.prompt_tokens ?? '?'} / completion ${usage.completion_tokens ?? '?'} / total ${usage.total_tokens ?? '?'}`;
        console.log(`Token 用量：${tokens}`);
    }
    console.log('下一步：node collocation-validate.js 该文件  → 修问题 → review.html 人工审校。');
}

main().catch((e) => {
    console.error(`未预期的错误：${e.message}`);
    process.exit(1);
});
