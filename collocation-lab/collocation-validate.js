// ============================================================================
// collocation-validate.js — 搭配库数据校验 CLI（Node）
//
// 用法：
//   node collocation-validate.js <输入.json> [选项]
//
// 选项：
//   --no-pinyin    跳过 pinyin-pro 深度拼音比对（默认开启）
//   --strict       有警告时也返回非 0 退出码（默认只有错误才返回 1）
//   --out 文件.json  把校验报告写入指定文件（默认 报告-<输入名>.json）
//   --json         控制台只输出 JSON 报告（供其他脚本调用）
//
// 示例：
//   node collocation-validate.js sample-output.json
//   node collocation-validate.js 第1课-初稿.json --strict
//
// 校验内容：
//   1. 结构检查（collocation-checks.js）：公式含 <key>本词</key>、例句含本词、
//      括号成对、翻译/词性/释义缺失、inText 与课文原文核对、全文查重……
//   2. 拼音深度比对（pinyin-pro）：逐句重算拼音，与 LLM 给出的拼音比对
//      （去掉声调后逐音节比较，多音字/儿化/变调导致的不一致会单独提示）。
//
// 退出码：0 = 通过（或仅有警告）；1 = 存在错误（--strict 时警告也算错误）。
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { checkDocument, plainText } = require('./collocation-checks.js');

// ---------------------------------------------------------------- 参数解析
function parseArgs(argv) {
    const args = { files: [], noPinyin: false, strict: false, out: null, jsonOnly: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--no-pinyin') args.noPinyin = true;
        else if (a === '--strict') args.strict = true;
        else if (a === '--json') args.jsonOnly = true;
        else if (a === '--out') args.out = argv[++i];
        else if (a.startsWith('--out=')) args.out = a.slice(6);
        else if (a.startsWith('-')) {
            console.error(`未知参数：${a}`);
            process.exit(2);
        } else args.files.push(a);
    }
    return args;
}

// ---------------------------------------------------------------- 拼音深度比对
const TONE_TO_BASE = {
    ā: 'a', á: 'a', ǎ: 'a', à: 'a',
    ē: 'e', é: 'e', ě: 'e', è: 'e',
    ī: 'i', í: 'i', ǐ: 'i', ì: 'i',
    ō: 'o', ó: 'o', ǒ: 'o', ò: 'o',
    ū: 'u', ú: 'u', ǔ: 'u', ù: 'u',
    ǖ: 'v', ǘ: 'v', ǚ: 'v', ǜ: 'v'
};

function stripTones(s) {
    return String(s ?? '')
        .replace(/[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/g, (ch) => TONE_TO_BASE[ch] || ch)
        .replace(/ü/g, 'v')
        .toLowerCase();
}

function syllablesOf(s) {
    return stripTones(s).split(/[^a-zv]+/).filter(Boolean);
}

/** 保留声调的连续字母串（用于声调级比对，忽略分词差异） */
function toneStringOf(s) {
    return String(s ?? '')
        .replace(/[^a-zA-Zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]+/g, '')
        .replace(/ü/g, 'v')
        .toLowerCase();
}

/**
 * 逐字符比较两条"带声调字母串"。
 * hard = 真正的声调错误（如 ǎ vs à）；
 * soft = 轻声差异（如 you vs yǒu，pinyin-pro 保留原调而通行写法标轻声），不算错误。
 */
function compareTones(a, b) {
    let hard = 0;
    let soft = 0;
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
        const ca = a[i];
        const cb = b[i];
        if (ca === cb) continue;
        const baseA = TONE_TO_BASE[ca] || ca;
        const baseB = TONE_TO_BASE[cb] || cb;
        const tonedA = TONE_TO_BASE[ca] !== undefined;
        const tonedB = TONE_TO_BASE[cb] !== undefined;
        if (baseA === baseB && (tonedA !== tonedB)) {
            soft++;
        } else {
            hard++;
        }
    }
    hard += Math.abs(a.length - b.length);
    return { hard, soft };
}

function makePinyinChecker() {
    let pinyin;
    try {
        ({ pinyin } = require('pinyin-pro'));
    } catch (e) {
        return null;
    }
    return (sentence) => {
        const text = plainText(sentence);
        const arr = pinyin(text, { toneType: 'symbol', type: 'array' });
        return arr.filter((t) => /[a-zA-ZüÜāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/.test(t));
    };
}

/** 深拼音检查：返回问题数组（挂在主 issue 列表里） */
function deepPinyinChecks(data) {
    const compute = makePinyinChecker();
    if (!compute) return [];
    const issues = [];
    data.words.forEach((w, wi) => {
        (Array.isArray(w?.senses) ? w.senses : []).forEach((sense, si) => {
            (Array.isArray(sense?.structures) ? sense.structures : []).forEach((st, ti) => {
                (Array.isArray(st?.examples) ? st.examples : []).forEach((ex, ei) => {
                    const provided = ex?.pinyin;
                    if (typeof provided !== 'string' || !provided.trim()) return;
                    let computed = [];
                    try {
                        computed = compute(ex.sentence);
                    } catch (e) {
                        return;
                    }
                    const got = syllablesOf(provided);
                    const want = syllablesOf(computed.join(' '));
                    const loc = { wordIndex: wi, senseIndex: si, structureIndex: ti, exampleIndex: ei, field: 'pinyin' };
                    const lettersEqual = got.join('') === want.join('');
                    if (lettersEqual) {
                        // 字母一致，再看声调（忽略分词连写差异；轻声差异不算错）
                        const toneDiff = compareTones(toneStringOf(provided), toneStringOf(computed.join(' ')));
                        if (toneDiff.hard > 0) {
                            issues.push({
                                id: 'pinyin-tone-mismatch',
                                level: 'warning',
                                location: loc,
                                word: w.word ?? null,
                                message: `拼音声调与计算值不一致（可能是声调标错，也可能是一/不变调差异）："${plainText(ex.sentence)}"。给出：${provided.trim()}；计算：${computed.join(' ')}。`
                            });
                        }
                        return;
                    }
                    const word = w.word ?? null;
                    const sentenceText = plainText(ex.sentence);
                    if (got.length !== want.length) {
                        issues.push({
                            id: 'pinyin-count-mismatch',
                            level: 'warning',
                            location: loc,
                            word,
                            message: `拼音音节数与汉字数不一致（给出 ${got.length} 个 / 计算 ${want.length} 个）："${sentenceText}"。计算值：${computed.join(' ')}（儿化、多音字请人工确认）。`
                        });
                    } else {
                        issues.push({
                            id: 'pinyin-letter-mismatch',
                            level: 'error',
                            location: loc,
                            word,
                            message: `拼音与 pinyin-pro 计算结果不一致："${sentenceText}"。给出：${provided.trim()}；计算：${computed.join(' ')}（可能是多音字误读，请人工确认）。`
                        });
                    }
                });
            });
        });
    });
    return issues;
}

// ---------------------------------------------------------------- 报告输出
function color(text, code) {
    if (!process.stdout.isTTY) return text;
    const colors = { red: '\u001b[31m', yellow: '\u001b[33m', green: '\u001b[32m', dim: '\u001b[2m', reset: '\u001b[0m' };
    return `${colors[code] ?? ''}${text}${colors.reset}`;
}

function printReport(report, jsonOnly) {
    if (jsonOnly) {
        console.log(JSON.stringify(report, null, 2));
        return;
    }
    const { stats } = report;
    console.log('============================================================');
    console.log(`校验完成：${report.file}`);
    console.log(`  词条 ${stats.words} · 义项 ${stats.senses} · 搭配 ${stats.structures} · 例句 ${stats.examples}`);
    console.log(`  ${color(`错误 ${stats.errors}`, stats.errors ? 'red' : 'green')} · ${color(`警告 ${stats.warnings}`, stats.warnings ? 'yellow' : 'green')}`);
    console.log('============================================================');
    if (report.issues.length === 0) {
        console.log(color('✓ 未发现问题。', 'green'));
        return;
    }
    // 按词分组
    const groups = new Map();
    for (const issue of report.issues) {
        const key = issue.word ?? '（文档级）';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(issue);
    }
    for (const [word, issues] of groups) {
        console.log(`\n【${word}】`);
        for (const issue of issues) {
            const loc = issue.location || {};
            const parts = [];
            if (loc.senseIndex != null) parts.push(`义项${loc.senseIndex + 1}`);
            if (loc.structureIndex != null) parts.push(`搭配${loc.structureIndex + 1}`);
            if (loc.exampleIndex != null) parts.push(`例句${loc.exampleIndex + 1}`);
            const where = parts.length ? ` ${parts.join('·')}` : '';
            const tag = issue.level === 'error' ? color('[错误]', 'red') : color('[警告]', 'yellow');
            console.log(`  ${tag}${where} ${issue.message}`);
        }
    }
}

// ---------------------------------------------------------------- 主流程
function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.files.length === 0) {
        console.log('用法：node collocation-validate.js <输入.json> [--no-pinyin] [--strict] [--out 报告.json] [--json]');
        process.exit(2);
    }
    const file = args.files[0];
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
        console.error(`无法读取文件：${file}（${e.message}）`);
        process.exit(2);
    }
    let data;
    try {
        data = JSON.parse(raw);
    } catch (e) {
        console.error(`JSON 解析失败：${e.message}`);
        process.exit(1);
    }

    const result = checkDocument(data);
    if (!args.noPinyin) {
        result.issues.push(...deepPinyinChecks(data));
    }
    result.issues.sort((a, b) => {
        const la = a.location?.wordIndex ?? -1;
        const lb = b.location?.wordIndex ?? -1;
        if (la !== lb) return la - lb;
        const sa = a.location?.senseIndex ?? -1;
        const sb = b.location?.senseIndex ?? -1;
        if (sa !== sb) return sa - sb;
        const ta = a.location?.structureIndex ?? -1;
        const tb = b.location?.structureIndex ?? -1;
        if (ta !== tb) return ta - tb;
        return (a.location?.exampleIndex ?? -1) - (b.location?.exampleIndex ?? -1);
    });
    result.stats.errors = result.issues.filter((i) => i.level === 'error').length;
    result.stats.warnings = result.issues.filter((i) => i.level === 'warning').length;

    const report = {
        file,
        checkedAt: new Date().toISOString(),
        deepPinyin: !args.noPinyin,
        stats: result.stats,
        issues: result.issues
    };

    printReport(report, args.jsonOnly);

    const outFile = args.out || path.join(path.dirname(file), `报告-${path.basename(file).replace(/\.json$/i, '')}.json`);
    try {
        fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
        if (!args.jsonOnly) console.log(`\n报告已写入：${outFile}`);
    } catch (e) {
        console.error(`写入报告失败：${e.message}`);
    }

    const failed = report.stats.errors > 0 || (args.strict && report.stats.warnings > 0);
    process.exit(failed ? 1 : 0);
}

main();
