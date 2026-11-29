// ============================================================================
// review.js — 搭配库人工审校页面逻辑
//
// 功能：导入 LLM 输出的搭配 JSON → 按词条/义项/搭配逐条审校 →
//       标记通过/删除/备注 → 导出干净 JSON 与审校记录。
// 校验：复用 collocation-checks.js 的浏览器版本（结构与语言学检查）。
// 草稿：自动保存到 localStorage（键 COLLOCATION_LAB_DRAFT_V1）。
//
// 提示：直接双击打开本页（file://）时 fetch 示例会失败，
//       请用本地服务器打开：npx serve .  或  python -m http.server 8080
// ============================================================================
'use strict';

(() => {
    const CHECKS = window.COLLOCATION_LAB_CHECKS;
    const { FIELD_NOTES, PATTERN_NOTATION } = window.COLLOCATION_LAB;
    const DRAFT_KEY = 'COLLOCATION_LAB_DRAFT_V1';

    const state = {
        doc: null,
        fileName: 'untitled',
        issues: [],
        approved: new Set(),
        deleted: new Set(),
        notes: new Map(),
        filter: 'all',
        search: '',
        editId: null
    };

    // ---------------------------------------------------------------- 工具
    const $ = (sel) => document.querySelector(sel);
    const structureId = (wi, si, ti) => `s${wi}-${si}-${ti}`;

    let toastTimer = null;
    function toast(msg) {
        const el = $('#toast');
        el.textContent = msg;
        el.classList.remove('hidden');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
    }

    function escapeHtml(s) {
        return String(s ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    /** 转义后仅放行 <key>/<SMALL>/<br/> 标记，用于展示例句与公式 */
    function renderMarkup(text) {
        return escapeHtml(text)
            .replace(/&lt;key&gt;/gi, '<mark class="headword">')
            .replace(/&lt;\/key&gt;/gi, '</mark>')
            .replace(/&lt;SMALL&gt;/gi, '<small>')
            .replace(/&lt;\/SMALL&gt;/gi, '</small>')
            .replace(/&lt;br\s*\/?&gt;/gi, '<br>')
            .replace(/&lt;sup&gt;/gi, '<sup>')
            .replace(/&lt;\/sup&gt;/gi, '</sup>');
    }

    function translationText(t) {
        return (CHECKS.translationTexts(t) || []).join(' / ');
    }

    /** 遍历所有搭配：返回 [{ wi, si, ti, id, word, sense, st }] */
    function allStructures() {
        const out = [];
        if (!state.doc || !Array.isArray(state.doc.words)) return out;
        state.doc.words.forEach((w, wi) => {
            (Array.isArray(w?.senses) ? w.senses : []).forEach((sense, si) => {
                (Array.isArray(sense?.structures) ? sense.structures : []).forEach((st, ti) => {
                    out.push({ wi, si, ti, id: structureId(wi, si, ti), word: w, sense, st });
                });
            });
        });
        return out;
    }

    function issueMap() {
        const byStructure = new Map();
        const byWord = new Map();
        for (const issue of state.issues) {
            const l = issue.location || {};
            if (l.structureIndex != null) {
                const id = structureId(l.wordIndex, l.senseIndex, l.structureIndex);
                if (!byStructure.has(id)) byStructure.set(id, []);
                byStructure.get(id).push(issue);
            } else if (l.wordIndex != null) {
                if (!byWord.has(l.wordIndex)) byWord.set(l.wordIndex, []);
                byWord.get(l.wordIndex).push(issue);
            } else {
                if (!byWord.has('__doc')) byWord.set('__doc', []);
                byWord.get('__doc').push(issue);
            }
        }
        return { byStructure, byWord };
    }

    // ---------------------------------------------------------------- 数据加载
    function extractJson(text) {
        const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        try {
            return JSON.parse(trimmed);
        } catch (e) { /* 继续 */ }
        const start = trimmed.indexOf('{');
        if (start < 0) return null;
        let depth = 0, inString = false, esc = false;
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
                    try { return JSON.parse(trimmed.slice(start, i + 1)); } catch (e) { return null; }
                }
            }
        }
        return null;
    }

    function loadDoc(data, fileName) {
        if (!data || typeof data !== 'object') {
            toast('数据格式不对：需要一个 JSON 对象。');
            return;
        }
        state.doc = data;
        state.fileName = fileName || 'untitled';
        state.approved = new Set();
        state.deleted = new Set();
        state.notes = new Map();
        state.editId = null;
        recompute();
        saveDraft();
        render();
        toast(`已加载：${state.doc.words?.length ?? 0} 个词条。`);
    }

    function recompute() {
        const result = CHECKS.checkDocument(state.doc);
        state.issues = result.issues;
    }

    // ---------------------------------------------------------------- 草稿
    let saveTimer = null;
    function saveDraft() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            if (!state.doc) return;
            try {
                localStorage.setItem(DRAFT_KEY, JSON.stringify({
                    doc: state.doc,
                    fileName: state.fileName,
                    approved: [...state.approved],
                    deleted: [...state.deleted],
                    notes: [...state.notes]
                }));
            } catch (e) { /* 存储满等异常忽略 */ }
        }, 400);
    }

    function restoreDraft() {
        try {
            const raw = localStorage.getItem(DRAFT_KEY);
            if (!raw) return false;
            const draft = JSON.parse(raw);
            if (!draft?.doc) return false;
            state.doc = draft.doc;
            state.fileName = draft.fileName || 'untitled';
            state.approved = new Set(draft.approved || []);
            state.deleted = new Set(draft.deleted || []);
            state.notes = new Map(draft.notes || []);
            recompute();
            render();
            $('#draft-bar').classList.remove('hidden');
            return true;
        } catch (e) {
            return false;
        }
    }

    function clearDraft() {
        localStorage.removeItem(DRAFT_KEY);
        $('#draft-bar').classList.add('hidden');
        toast('草稿已清空（数据仍在页面中）。');
    }

    // ---------------------------------------------------------------- 渲染
    function renderSummary() {
        const structures = allStructures();
        const alive = structures.filter((s) => !state.deleted.has(s.id));
        const map = issueMap();
        let errors = 0, warnings = 0;
        for (const s of alive) {
            const issues = map.byStructure.get(s.id) || [];
            errors += issues.filter((i) => i.level === 'error').length;
            warnings += issues.filter((i) => i.level === 'warning').length;
        }
        for (const w of map.byWord.get('__doc') || []) {
            if (w.level === 'error') errors++; else warnings++;
        }
        const approved = alive.filter((s) => state.approved.has(s.id)).length;
        const percent = alive.length ? Math.round((approved / alive.length) * 100) : 0;

        $('#chip-words').textContent = `词 ${state.doc?.words?.length ?? 0}`;
        $('#chip-structures').textContent = `搭配 ${alive.length}`;
        $('#chip-errors').textContent = `错误 ${errors}`;
        $('#chip-warnings').textContent = `警告 ${warnings}`;
        $('#chip-approved').textContent = `已通过 ${approved}/${alive.length}`;
        $('#progress-approved').value = percent;
    }

    function render() {
        if (!state.doc) {
            $('#summary-bar').classList.add('hidden');
            $('#empty-state').classList.remove('hidden');
            $('#main').querySelectorAll('.word-card').forEach((el) => el.remove());
            return;
        }
        $('#summary-bar').classList.remove('hidden');
        $('#empty-state').classList.add('hidden');
        renderSummary();

        const map = issueMap();
        const search = state.search.trim();
        const main = $('#main');
        main.querySelectorAll('.word-card').forEach((el) => el.remove());

        state.doc.words.forEach((w, wi) => {
            const wordText = w?.word ?? `words[${wi}]`;
            if (search && !wordText.includes(search)) return;

            const senseHtml = (Array.isArray(w?.senses) ? w.senses : []).map((sense, si) => {
                const structHtml = (Array.isArray(sense?.structures) ? sense.structures : []).map((st, ti) => {
                    const id = structureId(wi, si, ti);
                    return renderStructure({ wi, si, ti, id, word: w, sense, st }, map);
                }).join('');
                if (!structHtml) return '';
                const trans = translationText(sense?.translation);
                return `<div class="sense">
                    <div class="sense-head">
                        <span class="sense-index">${si + 1}</span>
                        ${sense?.partOfSpeech ? `<span class="sense-pos">${escapeHtml(sense.partOfSpeech)}</span>` : ''}
                        ${sense?.chineseDef ? `<span class="sense-def">${escapeHtml(sense.chineseDef)}</span>` : ''}
                        ${trans ? `<span class="sense-trans">${escapeHtml(trans)}</span>` : ''}
                    </div>
                    ${structHtml}
                </div>`;
            }).join('');

            const wordIssues = (map.byWord.get(wi) || []).filter((issue) => !issue.location?.structureIndex);
            const errCount = wordIssues.filter((i) => i.level === 'error').length;
            const warnCount = wordIssues.filter((i) => i.level === 'warning').length;

            const card = document.createElement('section');
            card.className = 'word-card';
            card.innerHTML = `
                <div class="word-card-head" data-action="toggle-word">
                    <span class="caret">▼</span>
                    <span class="word-name">${escapeHtml(wordText)}</span>
                    ${w?.pinyin ? `<span class="word-pinyin">${escapeHtml(w.pinyin)}</span>` : ''}
                    <span class="word-meta">
                        ${w?.hskLevel != null ? `<span class="badge badge-level">HSK ${escapeHtml(String(w.hskLevel))}</span>` : ''}
                        ${errCount ? `<span class="badge badge-error">错误 ${errCount}</span>` : ''}
                        ${warnCount ? `<span class="badge badge-warning">警告 ${warnCount}</span>` : ''}
                    </span>
                </div>
                <div class="word-body">${senseHtml}</div>`;
            main.appendChild(card);
        });

        // 过滤：有问题 / 未通过 / 已通过
        main.querySelectorAll('.word-card').forEach((card) => {
            const structCards = card.querySelectorAll('.structure-card');
            let visibleCount = 0;
            structCards.forEach((sc) => {
                const id = sc.dataset.id;
                const s = allStructures().find((x) => x.id === id);
                if (!s) return;
                const issues = (map.byStructure.get(id) || []);
                const deleted = state.deleted.has(id);
                const approved = state.approved.has(id);
                let show = state.filter === 'all';
                if (state.filter === 'issues') show = !deleted && issues.length > 0;
                if (state.filter === 'unapproved') show = !deleted && !approved;
                if (state.filter === 'approved') show = !deleted && approved;
                if (!show) {
                    sc.classList.add('hidden');
                } else {
                    sc.classList.remove('hidden');
                    visibleCount++;
                }
            });
            const hasSenseBody = card.querySelector('.sense') !== null;
            if (visibleCount === 0 && !hasSenseBody) card.classList.add('hidden');
            else card.classList.remove('hidden');
        });
    }

    function renderStructure({ wi, si, ti, id, word, sense, st }, map) {
        const deleted = state.deleted.has(id);
        const approved = state.approved.has(id);
        const issues = map.byStructure.get(id) || [];
        const errCount = issues.filter((i) => i.level === 'error').length;
        const warnCount = issues.filter((i) => i.level === 'warning').length;
        const wordText = word?.word ?? '';
        const pattern = st?.pattern ?? '';
        const classes = ['structure-card'];
        if (deleted) classes.push('deleted');
        if (approved) classes.push('approved');
        if (errCount > 0) classes.push('has-error');

        const issueHtml = issues.length
            ? `<div class="issue-list">${issues.map((i) =>
                `<div class="issue issue-${i.level}">${i.level === 'error' ? '✕' : '△'} ${escapeHtml(i.message)}</div>`).join('')}</div>`
            : '';

        const examplesHtml = (Array.isArray(st?.examples) ? st.examples : []).map((ex, ei) => {
            const exIssues = issues.filter((i) => i.location?.exampleIndex === ei);
            const exClass = exIssues.some((i) => i.level === 'error') ? ' example-error' : '';
            const source = ex?.source ? `<span class="badge badge-intext">${ex.source === 'text' ? '课文原句' : ex.source === 'edited' ? '已修改' : 'AI'}</span>` : '';
            return `<div class="example${exClass}">
                <div class="example-sentence">${renderMarkup(ex?.sentence)}</div>
                ${ex?.pinyin ? `<div class="example-pinyin">${escapeHtml(ex.pinyin)}</div>` : ''}
                ${translationText(ex?.translation) ? `<div class="example-trans">${escapeHtml(translationText(ex.translation))}</div>` : ''}
                <div class="example-meta">${source}</div>
            </div>`;
        }).join('');

        const patternTrans = translationText(st?.patternTranslation);
        const note = state.notes.get(id) || '';

        if (state.editId === id) {
            return `<article class="${classes.join(' ')}" data-id="${id}">
                <div class="structure-top"><span class="structure-pattern">${renderMarkup(pattern)}</span></div>
                <textarea class="edit-box" id="edit-area-${id}">${escapeHtml(JSON.stringify(st, null, 2))}</textarea>
                <div class="structure-actions">
                    <button class="btn btn-small btn-primary" data-action="save-edit" data-id="${id}">保存</button>
                    <button class="btn btn-small" data-action="cancel-edit" data-id="${id}">取消</button>
                </div>
            </article>`;
        }

        return `<article class="${classes.join(' ')}" data-id="${id}">
            <div class="structure-top">
                <div>
                    <span class="structure-pattern">${renderMarkup(pattern)}</span>
                    <div class="structure-badges">
                        ${st?.inText ? '<span class="badge badge-intext">课文中出现</span>' : ''}
                        ${approved ? '<span class="badge badge-ok">已通过</span>' : ''}
                        ${deleted ? '<span class="badge">已删除</span>' : ''}
                        ${errCount ? `<span class="badge badge-error">错误 ${errCount}</span>` : ''}
                        ${warnCount ? `<span class="badge badge-warning">警告 ${warnCount}</span>` : ''}
                    </div>
                    ${st?.patternDef ? `<div class="structure-def">${escapeHtml(st.patternDef)}</div>` : ''}
                    ${patternTrans ? `<div class="structure-def">${escapeHtml(patternTrans)}</div>` : ''}
                </div>
            </div>
            ${issueHtml}
            <div class="examples">${examplesHtml}</div>
            <div class="structure-actions">
                <button class="btn btn-small ${approved ? 'btn-danger' : 'btn-primary'}" data-action="toggle-approve" data-id="${id}">${approved ? '撤销通过' : '通过'}</button>
                <button class="btn btn-small" data-action="toggle-delete" data-id="${id}">${deleted ? '恢复' : '删除'}</button>
                <button class="btn btn-small" data-action="edit" data-id="${id}">编辑 JSON</button>
                <input class="note-input" type="text" placeholder="备注（可选）" value="${escapeHtml(note)}" data-action="note" data-id="${id}" />
            </div>
        </article>`;
    }

    // ---------------------------------------------------------------- 事件
    function bindEvents() {
        $('#btn-load-sample').addEventListener('click', async () => {
            try {
                const res = await fetch('sample-output.json');
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                loadDoc(await res.json(), 'sample-output.json');
            } catch (e) {
                toast('无法加载示例：请用本地服务器打开本页（npx serve . 或 python -m http.server）。');
            }
        });

        $('#btn-import-file').addEventListener('click', () => $('#file-input').click());
        $('#file-input').addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                const data = extractJson(String(reader.result));
                if (!data) toast('JSON 解析失败，请检查文件。');
                else loadDoc(data, file.name);
            };
            reader.readAsText(file, 'utf-8');
            e.target.value = '';
        });

        $('#btn-paste').addEventListener('click', () => {
            $('#paste-area').value = '';
            $('#dialog-paste').showModal();
        });
        $('#btn-paste-cancel').addEventListener('click', () => $('#dialog-paste').close());
        $('#btn-paste-ok').addEventListener('click', () => {
            const data = extractJson($('#paste-area').value);
            if (!data) { toast('JSON 解析失败，请检查粘贴内容。'); return; }
            loadDoc(data, '粘贴导入.json');
            $('#dialog-paste').close();
        });

        $('#btn-help').addEventListener('click', () => {
            const notation = $('#help-notation');
            notation.innerHTML = (PATTERN_NOTATION.rules || []).map((r) => `<li>${escapeHtml(r)}</li>`).join('');
            const fields = $('#help-fields');
            fields.innerHTML = Object.entries(FIELD_NOTES)
                .map(([k, v]) => `<p><code>${escapeHtml(k)}</code> — ${escapeHtml(v)}</p>`).join('');
            $('#dialog-help').showModal();
        });
        $('#btn-help-close').addEventListener('click', () => $('#dialog-help').close());

        $('#btn-approve-all').addEventListener('click', () => {
            allStructures().forEach((s) => { if (!state.deleted.has(s.id)) state.approved.add(s.id); });
            saveDraft();
            render();
            toast('已全部标记为通过。');
        });

        $('#btn-export').addEventListener('click', exportClean);
        $('#btn-export-review').addEventListener('click', exportReview);
        $('#btn-clear-draft').addEventListener('click', clearDraft);

        document.querySelectorAll('.filter-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('.filter-btn').forEach((b) => b.classList.remove('active'));
                btn.classList.add('active');
                state.filter = btn.dataset.filter;
                render();
            });
        });

        $('#search-box').addEventListener('input', (e) => {
            state.search = e.target.value;
            render();
        });

        // 主区事件委托
        $('#main').addEventListener('click', (e) => {
            const btn = e.target.closest('[data-action]');
            if (!btn) return;
            const action = btn.dataset.action;
            const id = btn.dataset.id;
            if (action === 'toggle-word') {
                btn.closest('.word-card').classList.toggle('collapsed');
                return;
            }
            if (action === 'toggle-approve') {
                if (state.approved.has(id)) state.approved.delete(id);
                else state.approved.add(id);
                saveDraft();
                render();
                return;
            }
            if (action === 'toggle-delete') {
                if (state.deleted.has(id)) state.deleted.delete(id);
                else { state.deleted.add(id); state.approved.delete(id); }
                saveDraft();
                render();
                return;
            }
            if (action === 'edit') {
                state.editId = id;
                render();
                return;
            }
            if (action === 'save-edit') {
                const area = document.getElementById(`edit-area-${id}`);
                const data = extractJson(area.value);
                if (!data || typeof data !== 'object' || Array.isArray(data)) {
                    toast('JSON 解析失败，或不是对象。');
                    return;
                }
                const [wi, si, ti] = id.slice(1).split('-').map(Number);
                state.doc.words[wi].senses[si].structures[ti] = data;
                state.editId = null;
                recompute();
                saveDraft();
                render();
                toast('已保存修改，并重新校验。');
                return;
            }
            if (action === 'cancel-edit') {
                state.editId = null;
                render();
                return;
            }
        });

        $('#main').addEventListener('change', (e) => {
            if (e.target.dataset.action === 'note') {
                const id = e.target.dataset.id;
                const value = e.target.value.trim();
                if (value) state.notes.set(id, value);
                else state.notes.delete(id);
                saveDraft();
            }
        });

        // 拖拽导入
        window.addEventListener('dragover', (e) => e.preventDefault());
        window.addEventListener('drop', (e) => {
            e.preventDefault();
            const file = e.dataTransfer.files?.[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                const data = extractJson(String(reader.result));
                if (!data) toast('JSON 解析失败，请检查文件。');
                else loadDoc(data, file.name);
            };
            reader.readAsText(file, 'utf-8');
        });
    }

    // ---------------------------------------------------------------- 导出
    function exportClean() {
        if (!state.doc) { toast('没有数据可导出。'); return; }
        const clean = JSON.parse(JSON.stringify(state.doc));
        const rebuiltWords = [];
        state.doc.words.forEach((w, wi) => {
            const rebuiltSenses = [];
            (Array.isArray(w.senses) ? w.senses : []).forEach((sense, si) => {
                const rebuiltStructures = [];
                (Array.isArray(sense.structures) ? sense.structures : []).forEach((st, ti) => {
                    if (!state.deleted.has(structureId(wi, si, ti))) rebuiltStructures.push(st);
                });
                if (rebuiltStructures.length > 0) rebuiltSenses.push({ ...sense, structures: rebuiltStructures });
            });
            if (rebuiltSenses.length > 0) rebuiltWords.push({ ...w, senses: rebuiltSenses });
        });
        clean.words = rebuiltWords;

        const blob = new Blob([JSON.stringify(clean, null, 2)], { type: 'application/json' });
        downloadBlob(blob, `搭配库-${state.fileName.replace(/\.json$/i, '')}-已审校.json`);
        toast(`已导出 ${clean.words.length} 个词条。`);
    }

    function exportReview() {
        if (!state.doc) { toast('没有数据可导出。'); return; }
        const record = {
            file: state.fileName,
            exportedAt: new Date().toISOString(),
            approvedIds: [...state.approved],
            deletedIds: [...state.deleted],
            notes: Object.fromEntries(state.notes)
        };
        const blob = new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' });
        downloadBlob(blob, `审校记录-${state.fileName.replace(/\.json$/i, '')}.json`);
        toast('审校记录已导出。');
    }

    function downloadBlob(blob, name) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 3000);
    }

    // ---------------------------------------------------------------- 启动
    function init() {
        bindEvents();
        const restored = restoreDraft();
        if (!restored) {
            render();
        }
        // 支持 ?sample=1 直接加载示例（演示/测试用）
        if (new URLSearchParams(location.search).has('sample')) {
            fetch('sample-output.json')
                .then((res) => (res.ok ? res.json() : null))
                .then((data) => { if (data) loadDoc(data, 'sample-output.json'); })
                .catch(() => {});
        }
    }

    init();
})();
