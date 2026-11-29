// ============================================================================
// collocation-checks.js — 搭配库数据 · 纯校验逻辑（Node 与浏览器共用）
//
// 输出统一的问题对象：
//   {
//     id:       问题编号（如 'pattern-missing-key'），
//     level:    'error' | 'warning'，
//     location: { wordIndex, senseIndex, structureIndex, exampleIndex, field }，
//     word:     所属词条，
//     message:  中文问题描述
//   }
//
// 用法：
//   Node : const { checkDocument } = require('./collocation-checks.js');
//   浏览器: <script src="collocation-checks.js"></script>
//           → window.COLLOCATION_LAB_CHECKS.checkDocument(data)
//
// 注意：这里只做"无需外部依赖"的结构与语言学检查；
//       深度拼音比对（pinyin-pro）在 collocation-validate.js（Node CLI）中。
// ============================================================================
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.COLLOCATION_LAB_CHECKS = api;
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // ---------------------------------------------------------------- 工具函数

    /** 去掉 <key> <SMALL> <br/> <sup> <i> 等标记，返回纯文本 */
    function plainText(s) {
        return String(s ?? '')
            .replace(/<\s*br\s*\/?\s*>/gi, ' ')
            .replace(/<\s*\/?\s*(key|SMALL|small|sup|i|b|em|strong)\s*\/?\s*>/gi, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /** 去掉所有非中文字符，用于"句子是否包含本词"判断 */
    function hanziOnly(s) {
        return plainText(s).replace(/[^\u4e00-\u9fff]/g, '');
    }

    /** 压缩空白 + 去标记 + 去标点，用于查重与课文匹配 */
    function normalizeForMatch(s) {
        return plainText(s).replace(/[^\u4e00-\u9fff0-9a-zA-Z]/g, '');
    }

    /** 公式去标点/空格/标记后归一化（用于搭配查重） */
    function normalizePattern(p) {
        return plainText(p).replace(/[^\u4e00-\u9fff0-9a-zA-Z（）()\[\]+/…·]/g, '');
    }

    /** 统计 <key> 开闭标记数量是否平衡 */
    function keyMarkupInfo(s) {
        const text = String(s ?? '');
        const open = (text.match(/<\s*key\s*>/gi) || []).length;
        const close = (text.match(/<\s*\/\s*key\s*>/gi) || []).length;
        return { open, close, balanced: open === close, count: open };
    }

    /** 取出所有 <key>…</key> 的内容 */
    function keyContents(s) {
        const re = /<\s*key\s*>(.*?)<\s*\/\s*key\s*>/gi;
        const out = [];
        let m;
        while ((m = re.exec(String(s ?? ''))) !== null) {
            out.push(plainText(m[1]));
        }
        return out;
    }

    /** 圆括号/方括号是否成对 */
    function balancedPairs(s) {
        const text = String(s ?? '');
        let round = 0;
        for (const ch of text) {
            if (ch === '（' || ch === '(') round++;
            if (ch === '）' || ch === ')') round--;
            if (round < 0) break;
        }
        let square = 0;
        for (const ch of text) {
            if (ch === '[') square++;
            if (ch === ']') square--;
            if (square < 0) break;
        }
        return { round: round === 0, square: square === 0 };
    }

    const TONE_MARKS = /[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/;
    const PINYIN_TOKEN = /^[a-zA-ZüÜāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]+$/;

    /** 拼音基础格式检查：返回 { tokens, hasTone, badTokens } */
    function pinyinBasics(s) {
        const text = String(s ?? '').trim();
        const tokens = text.split(/[\s,.;:!?，。！？；：、…—·"'“”‘’()（）[\]【】/]+/).filter(Boolean);
        const badTokens = tokens.filter((t) => !PINYIN_TOKEN.test(t));
        return { tokens, hasTone: TONE_MARKS.test(text), badTokens };
    }

    /** 提取翻译文本（支持 string / {translation} / 数组三种形态） */
    function translationTexts(t) {
        if (t == null) return [];
        if (typeof t === 'string') return t.trim() ? [t.trim()] : [];
        if (Array.isArray(t)) return t.map((x) => translationTexts(x)).flat();
        if (typeof t === 'object') return t.translation ? [String(t.translation)] : [];
        return [];
    }

    // ---------------------------------------------------------------- 问题构造

    function makeIssue(id, level, word, message, loc) {
        return {
            id,
            level,
            location: {
                wordIndex: loc?.wordIndex ?? null,
                senseIndex: loc?.senseIndex ?? null,
                structureIndex: loc?.structureIndex ?? null,
                exampleIndex: loc?.exampleIndex ?? null,
                field: loc?.field ?? null
            },
            word: word ?? null,
            message
        };
    }

    // ---------------------------------------------------------------- 主检查函数

    /**
     * 检查整份文档。
     * @param {object} data  LLM 输出的 JSON
     * @returns {{ issues: object[], stats: object }}
     */
    function checkDocument(data) {
        const issues = [];
        const add = (id, level, word, message, loc) => issues.push(makeIssue(id, level, word, message, loc));
        const stats = { words: 0, senses: 0, structures: 0, examples: 0, errors: 0, warnings: 0 };

        // ---------- 文档级 ----------
        if (data == null || typeof data !== 'object') {
            add('doc-not-object', 'error', null, '文档不是对象（或 JSON 解析失败）。');
            return { issues, stats: { ...stats, errors: 1 } };
        }
        if (data.lesson == null || typeof data.lesson !== 'object') {
            add('lesson-missing', 'error', null, '缺少 lesson 对象（课文信息）。');
        } else if (typeof data.lesson.text !== 'string' || !data.lesson.text.trim()) {
            add('lesson-text-missing', 'error', null, 'lesson.text（课文原文）缺失或为空；无法核对 inText 标记。');
        }
        if (!Array.isArray(data.words) || data.words.length === 0) {
            add('words-empty', 'error', null, 'words 数组缺失或为空。');
            return finish();
        }

        const lessonText = typeof data.lesson?.text === 'string' ? normalizeForMatch(data.lesson.text) : '';
        const wordSeen = new Map();

        // ---------- 词级 ----------
        data.words.forEach((w, wi) => {
            const word = typeof w === 'object' && w != null ? w : null;
            if (!word) {
                add('word-not-object', 'error', null, `words[${wi}] 不是对象。`, { wordIndex: wi });
                return;
            }
            const wtext = typeof word.word === 'string' ? word.word.trim() : '';
            if (!wtext) {
                add('word-empty', 'error', null, `words[${wi}] 缺少 word 字段。`, { wordIndex: wi });
                return;
            }
            stats.words++;
            if (wordSeen.has(wtext)) {
                add('word-duplicate', 'error', wtext, `词条"${wtext}"在文档中重复（首次出现在第 ${wordSeen.get(wtext) + 1} 条）。`, { wordIndex: wi });
            } else {
                wordSeen.set(wtext, wi);
            }
            if (!hanziOnly(wtext)) {
                add('word-no-hanzi', 'error', wtext, 'word 字段不含汉字。', { wordIndex: wi });
            }
            if (!word.pinyin) {
                add('word-pinyin-missing', 'warning', wtext, '缺少本词拼音（建议补全）。', { wordIndex: wi, field: 'pinyin' });
            }
            if (!Array.isArray(word.senses) || word.senses.length === 0) {
                add('senses-empty', 'error', wtext, 'senses 缺失或为空（每个词至少一个义项）。', { wordIndex: wi });
                return;
            }

            // ---------- 义项级 ----------
            word.senses.forEach((sense, si) => {
                stats.senses++;
                const loc = { wordIndex: wi, senseIndex: si };
                if (sense == null || typeof sense !== 'object') {
                    add('sense-not-object', 'error', wtext, `义项 ${si + 1} 不是对象。`, loc);
                    return;
                }
                if (!sense.chineseDef && translationTexts(sense.translation).length === 0) {
                    add('sense-def-missing', 'warning', wtext, `义项 ${si + 1} 缺少中文释义（chineseDef），建议补全。`, loc);
                }
                if (!sense.partOfSpeech) {
                    add('sense-pos-missing', 'warning', wtext, `义项 ${si + 1} 缺少词性（partOfSpeech）。`, loc);
                }
                if (!Array.isArray(sense.structures)) {
                    add('structures-missing', 'error', wtext, `义项 ${si + 1} 缺少 structures 数组。`, { ...loc, field: 'structures' });
                } else if (sense.structures.length === 0) {
                    add('structures-empty', 'warning', wtext, `义项 ${si + 1} 没有搭配；如该义项确无搭配可忽略。`, { ...loc, field: 'structures' });
                }

                // 常见偏误
                if (sense.errors != null) {
                    if (!Array.isArray(sense.errors)) {
                        add('errors-not-array', 'error', wtext, `义项 ${si + 1} 的 errors 应为字符串数组。`, { ...loc, field: 'errors' });
                    } else {
                        sense.errors.forEach((e, ei) => {
                            if (typeof e !== 'string' || !e.trim()) {
                                add('error-entry-invalid', 'error', wtext, `义项 ${si + 1} 的偏误第 ${ei + 1} 条为空或不是字符串。`, { ...loc, field: 'errors' });
                            } else if (!e.trim().startsWith('*')) {
                                add('error-entry-no-star', 'warning', wtext, `偏误第 ${ei + 1} 条建议以 * 开头标记错句（如"*我见面他"）。`, { ...loc, field: 'errors' });
                            }
                        });
                    }
                }

                // 关联词数组
                for (const field of ['synonymWords', 'antonymWords', 'relatedWords', 'sequentialWords', 'reverseSequentialWords', 'jumbledWords']) {
                    const arr = sense[field];
                    if (arr == null) continue;
                    if (!Array.isArray(arr)) {
                        add('wordlist-not-array', 'error', wtext, `义项 ${si + 1} 的 ${field} 应为数组。`, { ...loc, field });
                        continue;
                    }
                    arr.forEach((item, ii) => {
                        const ok = typeof item === 'string' || (item && typeof item === 'object' && typeof item.word === 'string');
                        if (!ok) {
                            add('wordlist-entry-invalid', 'error', wtext, `义项 ${si + 1} 的 ${field} 第 ${ii + 1} 条应为字符串或 {word} 对象。`, { ...loc, field });
                        }
                    });
                }

                // ---------- 搭配级 ----------
                const patternSeen = new Map();
                (Array.isArray(sense.structures) ? sense.structures : []).forEach((st, ti) => {
                    stats.structures++;
                    const sloc = { wordIndex: wi, senseIndex: si, structureIndex: ti };
                    if (st == null || typeof st !== 'object') {
                        add('structure-not-object', 'error', wtext, `义项 ${si + 1} 的搭配 ${ti + 1} 不是对象。`, sloc);
                        return;
                    }
                    const pattern = typeof st.pattern === 'string' ? st.pattern : '';
                    if (!pattern.trim()) {
                        add('pattern-empty', 'error', wtext, `搭配 ${ti + 1} 缺少 pattern（公式）。`, { ...sloc, field: 'pattern' });
                    } else {
                        const key = keyMarkupInfo(pattern);
                        if (key.count === 0) {
                            add('pattern-missing-key', 'error', wtext, `公式"${pattern}"未用 <key> 标记本词。`, { ...sloc, field: 'pattern' });
                        } else if (key.count > 1 || !key.balanced) {
                            add('pattern-key-count', 'error', wtext, `公式"${pattern}"中 <key> 应恰好出现一次。`, { ...sloc, field: 'pattern' });
                        } else {
                            const contents = keyContents(pattern);
                            if (contents[0] !== wtext && contents[0] !== plainText(wtext)) {
                                add('pattern-key-mismatch', 'error', wtext, `公式"${pattern}"中 <key> 标的是"${contents[0]}"，与词条"${wtext}"不一致。`, { ...sloc, field: 'pattern' });
                            }
                        }
                        const pairs = balancedPairs(pattern);
                        if (!pairs.round) {
                            add('pattern-paren-unbalanced', 'error', wtext, `公式"${pattern}"的圆括号不成对。`, { ...sloc, field: 'pattern' });
                        }
                        if (!pairs.square) {
                            add('pattern-bracket-unbalanced', 'warning', wtext, `公式"${pattern}"的方括号不成对。`, { ...sloc, field: 'pattern' });
                        }
                        if (!/[\u4e00-\u9fff]/.test(plainText(pattern))) {
                            add('pattern-no-hanzi', 'warning', wtext, `公式"${pattern}"不含汉字，请确认。`, { ...sloc, field: 'pattern' });
                        }
                        // 同义项内公式查重
                        const np = normalizePattern(pattern);
                        if (patternSeen.has(np)) {
                            add('pattern-duplicate', 'error', wtext, `义项 ${si + 1} 内公式重复："${pattern}" 与搭配 ${patternSeen.get(np) + 1} 相同。`, { ...sloc, field: 'pattern' });
                        } else {
                            patternSeen.set(np, ti);
                        }
                    }
                    if (st.inText != null && typeof st.inText !== 'boolean') {
                        add('intext-not-boolean', 'warning', wtext, `搭配 ${ti + 1} 的 inText 应为布尔值。`, { ...sloc, field: 'inText' });
                    }
                    if (st.patternDef != null && typeof st.patternDef !== 'string') {
                        add('patterndef-not-string', 'warning', wtext, `搭配 ${ti + 1} 的 patternDef 应为字符串。`, { ...sloc, field: 'patternDef' });
                    }
                    if (st.order != null && typeof st.order !== 'number') {
                        add('order-not-number', 'warning', wtext, `搭配 ${ti + 1} 的 order 应为数字。`, { ...sloc, field: 'order' });
                    }

                    const examples = st.examples;
                    if (!Array.isArray(examples)) {
                        add('examples-missing', 'error', wtext, `搭配 ${ti + 1}（${pattern || '无公式'}）缺少 examples 数组。`, { ...sloc, field: 'examples' });
                    } else {
                        if (examples.length === 0) {
                            add('examples-empty', 'error', wtext, `搭配 ${ti + 1}（${pattern || '无公式'}）没有例句。`, { ...sloc, field: 'examples' });
                        } else if (examples.length > 6) {
                            add('examples-too-many', 'warning', wtext, `搭配 ${ti + 1}（${pattern || '无公式'}）有 ${examples.length} 条例句，建议 2~5 条。`, { ...sloc, field: 'examples' });
                        } else if (examples.length < 2) {
                            add('examples-too-few', 'warning', wtext, `搭配 ${ti + 1}（${pattern || '无公式'}）只有 1 条例句，建议至少 2 条。`, { ...sloc, field: 'examples' });
                        }

                        // ---------- 例句级 ----------
                        let hasTextExample = false;
                        examples.forEach((ex, ei) => {
                            stats.examples++;
                            const eloc = { wordIndex: wi, senseIndex: si, structureIndex: ti, exampleIndex: ei };
                            if (ex == null || typeof ex !== 'object') {
                                add('example-not-object', 'error', wtext, `例句 ${ei + 1} 不是对象。`, eloc);
                                return;
                            }
                            const sentence = typeof ex.sentence === 'string' ? ex.sentence : '';
                            if (!sentence.trim()) {
                                add('sentence-empty', 'error', wtext, `例句 ${ei + 1} 的 sentence 为空。`, { ...eloc, field: 'sentence' });
                            } else {
                                const ekey = keyMarkupInfo(sentence);
                                if (ekey.count === 0) {
                                    add('sentence-missing-key', 'error', wtext, `例句"${plainText(sentence)}"未用 <key> 标记本词。`, { ...eloc, field: 'sentence' });
                                } else if (!ekey.balanced || ekey.count > 1) {
                                    add('sentence-key-unbalanced', 'error', wtext, `例句"${plainText(sentence)}"中 <key> 标记不平衡或多次出现。`, { ...eloc, field: 'sentence' });
                                } else if (keyContents(sentence)[0] !== wtext && keyContents(sentence)[0] !== plainText(wtext)) {
                                    add('sentence-key-mismatch', 'error', wtext, `例句"${plainText(sentence)}"中 <key> 标的是"${keyContents(sentence)[0]}"，与词条"${wtext}"不一致。`, { ...eloc, field: 'sentence' });
                                }
                                if (!hanziOnly(sentence).includes(hanziOnly(wtext))) {
                                    add('sentence-word-missing', 'error', wtext, `例句"${plainText(sentence)}"中没有出现本词"${wtext}"。`, { ...eloc, field: 'sentence' });
                                }
                            }
                            if (!ex.pinyin || typeof ex.pinyin !== 'string') {
                                add('pinyin-missing', 'error', wtext, `例句"${plainText(sentence)}"缺少 pinyin。`, { ...eloc, field: 'pinyin' });
                            } else {
                                const pb = pinyinBasics(ex.pinyin);
                                if (pb.tokens.length === 0) {
                                    add('pinyin-empty', 'error', wtext, `例句"${plainText(sentence)}"的拼音为空。`, { ...eloc, field: 'pinyin' });
                                }
                                if (pb.badTokens.length > 0) {
                                    add('pinyin-bad-token', 'warning', wtext, `例句"${plainText(sentence)}"的拼音含可疑符号：${pb.badTokens.join('、')}。`, { ...eloc, field: 'pinyin' });
                                }
                                if (!pb.hasTone) {
                                    add('pinyin-no-tone', 'warning', wtext, `例句"${plainText(sentence)}"的拼音没有声调符号，建议补全。`, { ...eloc, field: 'pinyin' });
                                }
                            }
                            if (translationTexts(ex.translation).length === 0) {
                                add('translation-missing', 'warning', wtext, `例句"${plainText(sentence)}"缺少翻译。`, { ...eloc, field: 'translation' });
                            }
                            if (ex.source != null && !['text', 'ai', 'edited'].includes(ex.source)) {
                                add('source-invalid', 'warning', wtext, `例句"${plainText(sentence)}"的 source 应为 text / ai / edited。`, { ...eloc, field: 'source' });
                            }
                            if (ex.source === 'text') hasTextExample = true;

                            // 课文原句核对（词级 + 例句级）
                            const isTextSource = ex.source === 'text' || (st.inText === true && ei === 0);
                            if (isTextSource && lessonText) {
                                const ns = normalizeForMatch(sentence);
                                if (!ns || !lessonText.includes(ns)) {
                                    const why = ex.source === 'text'
                                        ? '例句标注 source:"text"（课文原句）'
                                        : '搭配标记 inText=true，按规则第一条例句应为课文原句';
                                    add('text-sentence-not-found', 'error', wtext, `${why}，但课文中未找到该句："${plainText(sentence)}"。`, { ...eloc, field: 'sentence' });
                                }
                            }
                        });

                        if (st.inText === true && examples.length > 0 && !hasTextExample) {
                            add('intext-no-text-example', 'warning', wtext, `搭配 ${ti + 1}（${pattern || '无公式'}）标记 inText=true，但例句中没有 source:"text" 的课文原句。`, { ...sloc, field: 'inText' });
                        }
                    }
                });

                // 同义项内搭配 order 重复
                const orders = (Array.isArray(sense.structures) ? sense.structures : []).map((s) => s?.order).filter((o) => typeof o === 'number');
                if (orders.length > 0 && new Set(orders).size < orders.length) {
                    add('structure-order-duplicate', 'warning', wtext, `义项 ${si + 1} 内存在相同的搭配 order 值，建议调整为唯一。`, { ...loc, field: 'order' });
                }
            });
        });

        // ---------- 全文例句查重 ----------
        const sentenceSeen = new Map();
        data.words.forEach((w, wi) => {
            (Array.isArray(w?.senses) ? w.senses : []).forEach((sense, si) => {
                (Array.isArray(sense?.structures) ? sense.structures : []).forEach((st, ti) => {
                    (Array.isArray(st?.examples) ? st.examples : []).forEach((ex, ei) => {
                        const s = typeof ex?.sentence === 'string' ? ex.sentence : '';
                        if (!s.trim()) return;
                        const ns = normalizeForMatch(s);
                        if (!ns) return;
                        if (sentenceSeen.has(ns)) {
                            const [pw, pl] = sentenceSeen.get(ns);
                            add('sentence-duplicate', 'warning', w.word ?? null, `例句"${plainText(s)}"与"${pw}"下的例句重复（${pl}）。`, { wordIndex: wi, senseIndex: si, structureIndex: ti, exampleIndex: ei });
                        } else {
                            sentenceSeen.set(ns, [w.word ?? `words[${wi}]`, `义项 ${si + 1} / 搭配 ${ti + 1} / 例句 ${ei + 1}`]);
                        }
                    });
                });
            });
        });

        function finish() {
            for (const issue of issues) {
                if (issue.level === 'error') stats.errors++;
                else stats.warnings++;
            }
            return { issues, stats };
        }
        return finish();
    }

    /** 按级别/位置筛选问题（供审校页面使用） */
    function issuesFor(issues, { level, wordIndex, senseIndex, structureIndex, exampleIndex } = {}) {
        return issues.filter((issue) => {
            const l = issue.location || {};
            if (level && issue.level !== level) return false;
            if (wordIndex != null && l.wordIndex !== wordIndex) return false;
            if (senseIndex != null && l.senseIndex !== senseIndex) return false;
            if (structureIndex != null && l.structureIndex !== structureIndex) return false;
            if (exampleIndex != null && l.exampleIndex !== exampleIndex) return false;
            return true;
        });
    }

    return { checkDocument, issuesFor, plainText, normalizeForMatch, normalizePattern, keyMarkupInfo, keyContents, pinyinBasics, translationTexts };
}));
