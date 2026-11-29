// ============================================================================
// collocation-diff.js — 双模型（DeepSeek vs 豆包）结果对比 CLI
//
// 用法：
//   node collocation-diff.js <模型A.json> <模型B.json> [--out 对比.json] [--json]
//
// 对比内容（按词条 → 义项 → 搭配公式三级对齐）：
//   - 仅 A / 仅 B 出现的词条
//   - 同一词条下仅 A / 仅 B 出现的搭配公式
//   - 两边都有的公式：释义、inText、例句集合的差异
//   - 两边例句的交集 / 差集（课文原句两边应一致）
//
// 用途：两个模型各生成一版初稿后，找出分歧点，让审校只处理"意见不一致"的地方。
// 退出码：0（对比本身不算错误）；2 = 文件/参数问题。
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeForMatch, normalizePattern, plainText } = require('./collocation-checks.js');

function parseArgs(argv) {
    const args = { files: [], out: null, jsonOnly: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') args.jsonOnly = true;
        else if (a === '--out') args.out = argv[++i];
        else if (a.startsWith('--out=')) args.out = a.slice(6);
        else if (a.startsWith('-')) { console.error(`未知参数：${a}`); process.exit(2); }
        else args.files.push(a);
    }
    return args;
}

function loadJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        console.error(`无法读取/解析 ${file}：${e.message}`);
        process.exit(2);
    }
}

function senseKey(sense, index) {
    return typeof sense?.order === 'number' ? `order:${sense.order}` : `index:${index}`;
}

function buildIndex(data) {
    const byWord = new Map();
    (Array.isArray(data?.words) ? data.words : []).forEach((w, wi) => {
        const wtext = typeof w?.word === 'string' ? w.word.trim() : `words[${wi}]`;
        byWord.set(wtext, w);
    });
    return byWord;
}

function diffDocuments(a, b) {
    const indexA = buildIndex(a);
    const indexB = buildIndex(b);
    const report = {
        wordsOnlyA: [], wordsOnlyB: [],
        shared: []
    };

    const allWords = new Set([...indexA.keys(), ...indexB.keys()]);
    for (const word of [...allWords].sort((x, y) => x.localeCompare(y, 'zh-Hans-CN'))) {
        const wa = indexA.get(word);
        const wb = indexB.get(word);
        if (!wa) { report.wordsOnlyB.push(word); continue; }
        if (!wb) { report.wordsOnlyA.push(word); continue; }

        const sensesA = Array.isArray(wa.senses) ? wa.senses : [];
        const sensesB = Array.isArray(wb.senses) ? wb.senses : [];
        const senseKeys = [...new Set([...sensesA.map(senseKey), ...sensesB.map(senseKey)])];

        const wordDiff = { word, senses: [] };
        for (const sk of senseKeys) {
            const sa = sensesA.find((s, i) => senseKey(s, i) === sk);
            const sb = sensesB.find((s, i) => senseKey(s, i) === sk);
            const senseDiff = { sense: sk, patternsOnlyA: [], patternsOnlyB: [], patternDiffs: [] };
            const patA = new Map();   // 归一化公式 -> 结构数组（同名公式可能有多个）
            const patB = new Map();
            (Array.isArray(sa?.structures) ? sa.structures : []).forEach((st) => {
                if (st?.pattern) {
                    const key = normalizePattern(st.pattern);
                    if (!patA.has(key)) patA.set(key, []);
                    patA.get(key).push(st);
                }
            });
            (Array.isArray(sb?.structures) ? sb.structures : []).forEach((st) => {
                if (st?.pattern) {
                    const key = normalizePattern(st.pattern);
                    if (!patB.has(key)) patB.set(key, []);
                    patB.get(key).push(st);
                }
            });

            for (const [key, list] of patA) {
                if (!patB.has(key)) list.forEach((st) => senseDiff.patternsOnlyA.push(st.pattern));
            }
            for (const [key, list] of patB) {
                if (!patA.has(key)) list.forEach((st) => senseDiff.patternsOnlyB.push(st.pattern));
            }
            for (const [key, listA] of patA) {
                const listB = patB.get(key);
                if (!listB) continue;
                // 同名公式按出现顺序逐对比较
                const pairs = Math.max(listA.length, listB.length);
                for (let i = 0; i < pairs; i++) {
                    const stA = listA[i];
                    const stB = listB[i];
                    const diff = { pattern: stA?.pattern ?? listB[i].pattern, issues: [] };
                    if (!stA || !stB) {
                        diff.issues.push({ field: 'count', a: listA.length, b: listB.length });
                        senseDiff.patternDiffs.push(diff);
                        break;
                    }
                    if ((stA.patternDef ?? '') !== (stB.patternDef ?? '')) {
                        diff.issues.push({ field: 'patternDef', a: stA.patternDef ?? null, b: stB.patternDef ?? null });
                    }
                    if ((stA.inText ?? null) !== (stB.inText ?? null)) {
                        diff.issues.push({ field: 'inText', a: stA.inText ?? null, b: stB.inText ?? null });
                    }
                    const exA = new Map();
                    const exB = new Map();
                    (Array.isArray(stA.examples) ? stA.examples : []).forEach((ex) => {
                        if (ex?.sentence) exA.set(normalizeForMatch(ex.sentence), ex);
                    });
                    (Array.isArray(stB.examples) ? stB.examples : []).forEach((ex) => {
                        if (ex?.sentence) exB.set(normalizeForMatch(ex.sentence), ex);
                    });
                    const onlyA = [...exA.keys()].filter((k) => !exB.has(k)).map((k) => plainText(exA.get(k).sentence));
                    const onlyB = [...exB.keys()].filter((k) => !exA.has(k)).map((k) => plainText(exB.get(k).sentence));
                    if (onlyA.length || onlyB.length) {
                        diff.issues.push({ field: 'examples', a: onlyA, b: onlyB });
                    }
                    // 两边都有的例句，比较拼音是否一致
                    const pinyinDiffs = [];
                    for (const [k, ex] of exA) {
                        const other = exB.get(k);
                        if (other && ex.pinyin && other.pinyin && ex.pinyin.trim() !== other.pinyin.trim()) {
                            pinyinDiffs.push({ sentence: plainText(ex.sentence), a: ex.pinyin, b: other.pinyin });
                        }
                    }
                    if (pinyinDiffs.length) diff.issues.push({ field: 'pinyin', entries: pinyinDiffs });
                    if (diff.issues.length) senseDiff.patternDiffs.push(diff);
                }
            }

            if (senseDiff.patternsOnlyA.length || senseDiff.patternsOnlyB.length || senseDiff.patternDiffs.length) {
                wordDiff.senses.push(senseDiff);
            }
        }
        report.shared.push(wordDiff);
    }
    return report;
}

function printReport(report, fileA, fileB, jsonOnly) {
    const counts = {
        wordsOnlyA: report.wordsOnlyA.length,
        wordsOnlyB: report.wordsOnlyB.length,
        patternsOnlyA: report.shared.reduce((n, w) => n + w.senses.reduce((m, s) => m + s.patternsOnlyA.length, 0), 0),
        patternsOnlyB: report.shared.reduce((n, w) => n + w.senses.reduce((m, s) => m + s.patternsOnlyB.length, 0), 0),
        patternDiffs: report.shared.reduce((n, w) => n + w.senses.reduce((m, s) => m + s.patternDiffs.length, 0), 0)
    };
    if (jsonOnly) {
        console.log(JSON.stringify({ fileA, fileB, counts, report }, null, 2));
        return;
    }
    console.log('============================================================');
    console.log(`对比：${fileA}  vs  ${fileB}`);
    console.log(`  仅A词条 ${counts.wordsOnlyA} · 仅B词条 ${counts.wordsOnlyB} · ` +
        `仅A搭配 ${counts.patternsOnlyA} · 仅B搭配 ${counts.patternsOnlyB} · 分歧搭配 ${counts.patternDiffs}`);
    console.log('============================================================');

    if (report.wordsOnlyA.length) {
        console.log('\n[仅 A 出现的词条]');
        report.wordsOnlyA.forEach((w) => console.log(`  - ${w}`));
    }
    if (report.wordsOnlyB.length) {
        console.log('\n[仅 B 出现的词条]');
        report.wordsOnlyB.forEach((w) => console.log(`  - ${w}`));
    }
    for (const wd of report.shared) {
        const lines = [];
        for (const sd of wd.senses) {
            sd.patternsOnlyA.forEach((p) => lines.push(`    仅A公式：${p}`));
            sd.patternsOnlyB.forEach((p) => lines.push(`    仅B公式：${p}`));
            for (const pd of sd.patternDiffs) {
                lines.push(`    分歧公式：${pd.pattern}`);
                for (const issue of pd.issues) {
                    if (issue.field === 'examples') {
                        lines.push(`      例句差异 → A 独有 ${issue.a.length} 条：${issue.a.join(' / ')}`);
                        lines.push(`                 B 独有 ${issue.b.length} 条：${issue.b.join(' / ')}`);
                    } else if (issue.field === 'pinyin') {
                        issue.entries.forEach((e) => {
                            lines.push(`      拼音差异："${e.sentence}" A:${e.a} B:${e.b}`);
                        });
                    } else if (issue.field === 'inText') {
                        lines.push(`      inText 不一致：A=${issue.a} B=${issue.b}`);
                    } else {
                        lines.push(`      ${issue.field} 不一致：A="${issue.a}" B="${issue.b}"`);
                    }
                }
            }
        }
        if (lines.length) {
            console.log(`\n【${wd.word}】`);
            lines.forEach((l) => console.log(l));
        }
    }
    if (counts.wordsOnlyA + counts.wordsOnlyB + counts.patternsOnlyA + counts.patternsOnlyB + counts.patternDiffs === 0) {
        console.log('\n✓ 两份结果完全一致。');
    }
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.files.length < 2) {
        console.log('用法：node collocation-diff.js <模型A.json> <模型B.json> [--out 对比.json] [--json]');
        process.exit(2);
    }
    const [fileA, fileB] = args.files;
    const a = loadJson(fileA);
    const b = loadJson(fileB);
    const report = diffDocuments(a, b);
    printReport(report, fileA, fileB, args.jsonOnly);

    const outFile = args.out || path.join(path.dirname(fileA), '对比-双模型.json');
    fs.writeFileSync(outFile, JSON.stringify({ fileA, fileB, checkedAt: new Date().toISOString(), report }, null, 2), 'utf8');
    if (!args.jsonOnly) console.log(`\n对比报告已写入：${outFile}`);
}

main();
