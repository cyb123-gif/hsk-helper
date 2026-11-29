// ============================================================================
// wordlist-to-input.js — 教材生词表 → 搭配生成输入 JSON 转换器
//
// 把你手头的词表文件（extracted_vocab.txt / hsk3_words.txt 这类格式）
// 转换成 collocation-generate.js 需要的输入格式：
//   { "lesson": {...}, "words": [ { "word", "senses": [...] } ] }
//
// 用法：
//   node wordlist-to-input.js <词表文件> [选项]
//
// 选项：
//   --lesson-file 文件.txt    课文原文文件（UTF-8）
//   --lesson-text "课文……"    直接指定课文原文
//   --text-from-examples      没有课文时，用词表例句拼成临时课文（仅供试跑，
//                             正式使用时请换成真实课文原文）
//   --book "书名"             教材名（默认"未命名教材"）
//   --lesson-no 1            课号
//   --lesson-title "标题"    课标题
//   --limit 30               只取前 N 个词（试跑用）
//   --out 输出.json          输出文件（默认 输入-<词表名>.json）
//
// 支持的词表格式（自动识别，可混用）：
//   A. [词][词性][英文释义][例句]                  例：[帮助][动词][help][同学有困难，我会主动帮助他。]
//   B. 1 [词][词性缩写][英文释义][例句]            例：1 [把握][动、名][grasp][我们要把握住这次机会。]
//      词性缩写：名/动/形/副/介/量/连/助/叹/数/代
//   C. 每行一个词（纯词表）
//
// 说明：
//   - 同一词出现多条（如"把 ¹""把 ²"）会合并成多个义项（senses）；
//   - 词表的英文释义、例句会放进 hint 字段，提示词会引导模型参考它们。
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');

const POS_MAP = {
    '动词': 'v.', '名词': 'n.', '形容词': 'adj.', '副词': 'adv.',
    '代词': 'pron.', '连词': 'conj.', '介词': 'prep.', '助词': 'part.',
    '量词': 'mw.', '数词': 'num.', '叹词': 'int.',
    '名': 'n.', '动': 'v.', '形': 'adj.', '副': 'adv.',
    '介': 'prep.', '量': 'mw.', '连': 'conj.', '助': 'part.',
    '叹': 'int.', '数': 'num.', '代': 'pron.'
};

function parseArgs(argv) {
    const args = {
        files: [], lessonFile: null, lessonText: null, textFromExamples: false,
        book: '未命名教材', lessonNo: 1, lessonTitle: '', limit: 0, out: null
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--lesson-file') args.lessonFile = argv[++i];
        else if (a.startsWith('--lesson-file=')) args.lessonFile = a.slice(14);
        else if (a === '--lesson-text') args.lessonText = argv[++i];
        else if (a.startsWith('--lesson-text=')) args.lessonText = a.slice(14);
        else if (a === '--text-from-examples') args.textFromExamples = true;
        else if (a === '--book') args.book = argv[++i];
        else if (a.startsWith('--book=')) args.book = a.slice(7);
        else if (a === '--lesson-no') args.lessonNo = argv[++i];
        else if (a.startsWith('--lesson-no=')) args.lessonNo = a.slice(12);
        else if (a === '--lesson-title') args.lessonTitle = argv[++i];
        else if (a.startsWith('--lesson-title=')) args.lessonTitle = a.slice(14);
        else if (a === '--limit') args.limit = Number(argv[++i]);
        else if (a.startsWith('--limit=')) args.limit = Number(a.slice(8));
        else if (a === '--out') args.out = argv[++i];
        else if (a.startsWith('--out=')) args.out = a.slice(6);
        else if (a.startsWith('-')) { console.error(`未知参数：${a}`); process.exit(2); }
        else args.files.push(a);
    }
    return args;
}

function mapPos(posText) {
    const parts = String(posText ?? '')
        .split(/[、,，/]/)
        .map((p) => p.trim())
        .filter(Boolean);
    const mapped = parts.map((p) => POS_MAP[p] || p).filter(Boolean);
    return [...new Set(mapped)].join('/');
}

/** 解析一行词表。返回 { word, partOfSpeech, gloss, example } 或 null */
function parseLine(line) {
    const raw = line.trim();
    if (!raw) return null;

    // 格式 A：可能有 [数字] 前缀；[词][词性][释义][例句]
    let m = raw.match(/^(?:\[\d+\])?\s*\[([^\]\[]+)\]\[([^\]\[]+)\]\[([^\]\[]*)\](?:\[([^\]\[]*)\])?\s*$/);
    if (m) {
        return {
            word: m[1].replace(/[\s\u00b9\u00b2\u00b3¹²³]+$/, '').trim(),
            partOfSpeech: mapPos(m[2]),
            gloss: m[3].trim(),
            example: (m[4] ?? '').trim()
        };
    }

    // 格式 B：数字前缀 + 空格；[词][词性][释义][例句]
    m = raw.match(/^\d+\s*[.、)]?\s*\[([^\]\[]+)\]\[([^\]\[]+)\]\[([^\]\[]*)\](?:\[([^\]\[]*)\])?\s*$/);
    if (m) {
        return {
            word: m[1].replace(/[\s\u00b9\u00b2\u00b3¹²³]+$/, '').trim(),
            partOfSpeech: mapPos(m[2]),
            gloss: m[3].trim(),
            example: (m[4] ?? '').trim()
        };
    }

    // 格式 C：纯词
    if (/^[\u4e00-\u9fff·\s-]{1,20}$/.test(raw) && !/^\d+$/.test(raw)) {
        return { word: raw.trim(), partOfSpeech: '', gloss: '', example: '' };
    }
    return null;
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.files.length === 0) {
        console.log('用法：node wordlist-to-input.js <词表文件> [--lesson-file 课文.txt | --text-from-examples] [--limit N]');
        process.exit(2);
    }
    const file = args.files[0];
    let lines;
    try {
        lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    } catch (e) {
        console.error(`无法读取词表文件：${file}（${e.message}）`);
        process.exit(2);
    }

    // 解析 + 按词合并（同名多词条 → 多义项）
    const byWord = new Map();
    let skipped = 0;
    for (const line of lines) {
        const entry = parseLine(line);
        if (!entry) { if (line.trim()) skipped++; continue; }
        if (!entry.word) { skipped++; continue; }
        if (!byWord.has(entry.word)) byWord.set(entry.word, []);
        byWord.get(entry.word).push(entry);
    }

    let words = [...byWord.entries()].map(([word, entries]) => {
        const senses = entries.map((e, i) => {
            const sense = {};
            if (e.partOfSpeech) sense.partOfSpeech = e.partOfSpeech;
            const hint = {};
            if (e.gloss) hint.gloss = e.gloss;
            if (e.example) hint.example = e.example;
            if (Object.keys(hint).length) sense.hint = hint;
            if (entries.length > 1) sense.order = entries.length - i; // 靠前的词条义项权重更高
            return sense;
        });
        return { word, senses };
    });

    if (args.limit > 0) words = words.slice(0, args.limit);

    // 课文原文
    let lessonText = args.lessonText ?? '';
    let textSource = '';
    if (args.lessonFile) {
        try {
            lessonText = fs.readFileSync(args.lessonFile, 'utf8').replace(/\s+/g, ' ').trim();
            textSource = args.lessonFile;
        } catch (e) {
            console.error(`无法读取课文文件：${args.lessonFile}（${e.message}）`);
            process.exit(2);
        }
    } else if (!lessonText && args.textFromExamples) {
        const examples = words.flatMap((w) => w.senses.flatMap((s) => (s.hint?.example ? [s.hint.example] : [])));
        lessonText = [...new Set(examples)].join('');
        textSource = '由词表例句拼成（临时）';
    }

    const out = {
        lesson: {
            bookName: args.book,
            lessonNo: args.lessonNo,
            lessonTitle: args.lessonTitle || path.basename(file).replace(/\.[^.]+$/, ''),
            text: lessonText,
            notes: textSource ? `课文来源：${textSource}` : ''
        },
        words
    };

    const outFile = args.out || path.join(path.dirname(file), `输入-${path.basename(file).replace(/\.[^.]+$/, '')}.json`);
    fs.writeFileSync(outFile, JSON.stringify(out, null, 2), 'utf8');
    console.log(`转换完成：${words.length} 个词条（合并后 ${[...new Set(words.map((w) => w.word))].length} 个不重复词，跳过 ${skipped} 行无法识别的）`);
    console.log(`已写入：${outFile}`);
    if (!lessonText.trim()) {
        console.log('提示：lesson.text 为空。请加 --lesson-file 课文.txt 或 --text-from-examples，否则生成器会拒绝执行。');
    }
    console.log('下一步：node collocation-generate.js ' + JSON.stringify(outFile) + ' --provider deepseek');
}

main();
