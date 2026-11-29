// ============================================================================
// collocation-schema.js — 教材课文搭配库 · 数据契约
//
// 用途：
//   1. 定义 LLM（DeepSeek / 豆包）输出必须符合的 JSON 结构（可贴进提示词）；
//   2. 供 collocation-validate.js（Node 校验）与 review 审校页面（浏览器）
//      共同引用，保证"生成 → 校验 → 审校 → 入库"全流程字段一致。
//
// 加载方式（UMD）：
//   Node : const { COLLOCATION_SCHEMA, FIELD_NOTES } = require('./collocation-schema.js');
//   浏览器: <script src="collocation-schema.js"></script>
//           → window.COLLOCATION_LAB = { COLLOCATION_SCHEMA, FIELD_NOTES }
//
// 设计说明：
//   结构参考"学习词典"的常见做法：搭配（structures）挂在"义项（senses）"下，
//   pattern 是"类联接公式"（如 V（有/增加/培养）+<key>爱好</key>），
//   每个搭配配 2~5 条例句，例句带拼音、翻译、来源标记与排序权重。
// ============================================================================
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.COLLOCATION_LAB = api;
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // ---------------------------------------------------------------- 片段定义
    const TRANSLATION_SCHEMA = {
        oneOf: [
            { type: 'string' },
            {
                type: 'object',
                required: ['translation'],
                properties: {
                    language: { type: 'string', description: 'ISO 语言码，如 en / zh-Hans' },
                    translation: { type: 'string' }
                }
            },
            {
                type: 'array',
                minItems: 1,
                items: {
                    type: 'object',
                    required: ['translation'],
                    properties: {
                        language: { type: 'string' },
                        translation: { type: 'string' }
                    }
                }
            }
        ]
    };

    const WORD_REF_SCHEMA = {
        oneOf: [
            { type: 'string' },
            {
                type: 'object',
                required: ['word'],
                properties: {
                    word: { type: 'string' },
                    order: { type: 'number' }
                }
            }
        ]
    };

    const EXAMPLE_SCHEMA = {
        type: 'object',
        required: ['sentence', 'pinyin'],
        properties: {
            order: { type: 'number', description: '排序权重，越大越靠前' },
            sentence: { type: 'string', description: '例句，本词用 <key>词</key> 标出' },
            pinyin: { type: 'string', description: '全句拼音（含声调）' },
            translation: TRANSLATION_SCHEMA,
            source: { enum: ['text', 'ai', 'edited'], description: '例句来源：课文原句 / AI 生成 / 人工修改' }
        },
        additionalProperties: true
    };

    const STRUCTURE_SCHEMA = {
        type: 'object',
        required: ['pattern', 'examples'],
        properties: {
            order: { type: 'number', description: '搭配排序权重，越大越靠前' },
            pattern: { type: 'string', description: '类联接公式，必须包含 <key>本词</key>' },
            patternDef: { type: 'string', description: '公式释义（中文，可空）' },
            patternTranslation: TRANSLATION_SCHEMA,
            inText: { type: 'boolean', description: '该搭配是否在课文中真实出现' },
            examples: {
                type: 'array',
                minItems: 1,
                maxItems: 6,
                items: EXAMPLE_SCHEMA
            }
        },
        additionalProperties: true
    };

    const SENSE_SCHEMA = {
        type: 'object',
        required: ['structures'],
        properties: {
            order: { type: 'number', description: '义项排序，常用义项在前（越大越靠前）' },
            partOfSpeech: { type: 'string', description: '词性，如 v. / n. / adj. / adv.' },
            chineseDef: { type: 'string', description: '中文释义' },
            translation: TRANSLATION_SCHEMA,
            structures: { type: 'array', minItems: 1, items: STRUCTURE_SCHEMA },
            errors: {
                type: 'array',
                items: { type: 'string' },
                description: '常见偏误，错句以 * 开头，如 "*我见面他。 应为：我跟他见面。"'
            },
            synonymWords: { type: 'array', items: WORD_REF_SCHEMA },
            antonymWords: { type: 'array', items: WORD_REF_SCHEMA },
            relatedWords: { type: 'array', items: WORD_REF_SCHEMA },
            sequentialWords: { type: 'array', items: WORD_REF_SCHEMA, description: '正序词（词头相同的词）' },
            reverseSequentialWords: { type: 'array', items: WORD_REF_SCHEMA, description: '逆序词（词尾相同的词）' },
            jumbledWords: { type: 'array', items: WORD_REF_SCHEMA, description: '乱序词（含本词字的其他词）' }
        },
        additionalProperties: true
    };

    const WORD_SCHEMA = {
        type: 'object',
        required: ['word', 'senses'],
        properties: {
            word: { type: 'string', description: '词条（简体）' },
            pinyin: { type: 'string', description: '本词拼音（含声调）' },
            hskLevel: { oneOf: [{ type: 'string' }, { type: 'number' }], description: 'HSK 等级 1-9，可选' },
            senses: { type: 'array', minItems: 1, items: SENSE_SCHEMA }
        },
        additionalProperties: true
    };

    const DOCUMENT_SCHEMA = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        title: '课文搭配库文档',
        type: 'object',
        required: ['lesson', 'words'],
        properties: {
            lesson: {
                type: 'object',
                required: ['text'],
                properties: {
                    bookName: { type: 'string' },
                    lessonNo: { oneOf: [{ type: 'string' }, { type: 'number' }] },
                    lessonTitle: { type: 'string' },
                    text: { type: 'string', description: '课文原文（含标点）' },
                    notes: { type: 'string', description: '课文备注（可空）' }
                },
                additionalProperties: true
            },
            words: { type: 'array', minItems: 1, items: WORD_SCHEMA }
        },
        additionalProperties: true
    };

    // ---------------------------------------------------------------- 字段中文说明
    // 审校页面"帮助"面板使用；键为字段路径。
    const FIELD_NOTES = {
        'lesson.text': '课文原文。校验器用它核对 inText 标记与课文原句。',
        'words[].word': '词条（简体中文），整个搭配库的主键。',
        'words[].pinyin': '本词拼音，如 àihào（含声调）。',
        'words[].hskLevel': 'HSK 等级 1-9（可选，用于难度控制）。',
        'words[].senses': '义项列表。搭配必须挂在正确的义项下。',
        'senses[].order': '义项排序权重，常用义项值更大、排更前。',
        'senses[].partOfSpeech': '词性：v. / n. / adj. / adv. 等。',
        'senses[].chineseDef': '中文释义，与搭配、例句保持一致。',
        'senses[].structures': '该义项的搭配（类联接公式 + 例句）。',
        'structures[].order': '搭配排序权重，越大越靠前。',
        'structures[].pattern': '类联接公式。必须包含 <key>本词</key>，且只标一次。',
        'structures[].patternDef': '公式释义。如 <key>爱好</key>+者 → "意思是喜欢……的人"。',
        'structures[].patternTranslation': '公式的翻译（通常为英文）。',
        'structures[].inText': 'true 表示该搭配在课文中真实出现。',
        'structures[].examples': '例句 2~5 条。课文原句放第一条并标 source:"text"。',
        'examples[].order': '例句排序权重，越大越靠前。',
        'examples[].sentence': '例句全文，本词用 <key>词</key> 标出。',
        'examples[].pinyin': '全句拼音（含声调）。',
        'examples[].translation': '例句翻译：字符串 / {language,translation} / 多语言数组。',
        'examples[].source': 'text=课文原句；ai=AI 生成；edited=人工修改。',
        'senses[].errors': '常见偏误。错句以 * 开头。'
    };

    const PATTERN_NOTATION = {
        title: '类联接公式记法',
        rules: [
            '<key>词</key> — 标记本词（每个公式只出现一次）',
            'V（a/b/c） — 动词槽位，括号内是常见填充动词',
            'O（a/b） — 宾语槽位，括号内是常见宾语',
            'Modifier（a/b） — 定语/修饰语槽位',
            '（+的） — "的"可有可无',
            'Num[几] — 数词槽位，方括号内是典型数词',
            '+ — 连接前后成分',
            '（+O） — 整个括号内成分可选',
            '… — 开放的、无需列举的成分',
            '（很/不+）多 — 嵌套可选：很多 / 不多 都可以'
        ]
    };

    return { COLLOCATION_SCHEMA: DOCUMENT_SCHEMA, FIELD_NOTES, PATTERN_NOTATION };
}));
