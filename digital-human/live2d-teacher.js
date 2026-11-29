// ============================================================================
// live2d-teacher.js — Live2D 数字人老师（移植自主站 index.html 的实现）
//
// 依赖（本地 + CDN 兜底，与主站一致）：
//   vendor/pixi.min.js       PixiJS v6（pixi-live2d-display 0.4.0 只兼容 v6）
//   vendor/live2d.min.js     Cubism 2.1 核心
//   vendor/cubism2.min.js    pixi-live2d-display cubism2 打包
// 模型：
//   live2d/shizuku（小原·默认）、live2d/izumi（泉）
//
// 对外 API（挂在 window.Live2DTeacher）：
//   init(stageEl, statusEl)  初始化并渲染到舞台元素
//   setModel(name)           切换模型（shizuku / izumi）
//   setSpeaking(v)           true=老师正在说话（暂停待机动作，嘴型由 setMouth 驱动）
//   setMouth(0..1)           嘴型开合（由 TRTC 远端音量驱动）
//   setListening(v)          true=学生正在说话（身体前倾、轻轻点头、直视前方）
//   get ready()              模型是否加载完成
//
// 与主站的区别：嘴型/听态由 TRTC 的实时音量回调直接驱动，
// 不需要 AnalyserNode；音量每 100ms 来一次，内部做平滑。
// ============================================================================
'use strict';

(() => {
    if (window.Live2DTeacher) return; // 已加载

    const SCRIPT_URLS = [
        // [PixiJS v6]
        ['../vendor/pixi.min.js',
         'https://gcore.jsdelivr.net/npm/pixi.js@6.5.10/dist/browser/pixi.min.js',
         'https://cdn.jsdelivr.net/npm/pixi.js@6.5.10/dist/browser/pixi.min.js',
         'https://registry.npmmirror.com/pixi.js/6.5.10/files/dist/browser/pixi.min.js',
         'https://unpkg.com/pixi.js@6.5.10/dist/browser/pixi.min.js'],
        // [Cubism 2.1 核心]
        ['../vendor/live2d.min.js',
         'https://gcore.jsdelivr.net/gh/dylanNew/live2d/webgl/Live2D/lib/live2d.min.js',
         'https://cdn.jsdelivr.net/gh/dylanNew/live2d/webgl/Live2D/lib/live2d.min.js',
         'https://fastly.jsdelivr.net/gh/dylanNew/live2d/webgl/Live2D/lib/live2d.min.js'],
        // [pixi-live2d-display cubism2 打包]
        ['../vendor/cubism2.min.js',
         'https://gcore.jsdelivr.net/npm/pixi-live2d-display@0.4.0/dist/cubism2.min.js',
         'https://cdn.jsdelivr.net/npm/pixi-live2d-display@0.4.0/dist/cubism2.min.js',
         'https://unpkg.com/pixi-live2d-display@0.4.0/dist/cubism2.min.js',
         'https://fastly.jsdelivr.net/npm/pixi-live2d-display@0.4.0/dist/cubism2.min.js']
    ];

    const MODELS = {
        shizuku: {
            name: '小原',
            url: '../live2d/shizuku/shizuku.model.json',
            fallbacks: [
                'https://gcore.jsdelivr.net/gh/guansss/pixi-live2d-display@master/test/assets/shizuku/shizuku.model.json',
                'https://cdn.jsdelivr.net/gh/guansss/pixi-live2d-display@master/test/assets/shizuku/shizuku.model.json',
                'https://fastly.jsdelivr.net/gh/guansss/pixi-live2d-display@master/test/assets/shizuku/shizuku.model.json'
            ]
        },
        izumi: { name: '泉', url: '../live2d/izumi/izumi.model.json', fallbacks: [] }
    };

    const state = {
        app: null,
        model: null,
        stage: null,
        statusEl: null,
        initPromise: null,
        probedUrl: null,
        ready: false,
        failed: false,
        // 行为状态
        speaking: false,
        listening: false,
        mouthTarget: 0,
        mouthCurrent: 0,
        idlePaused: false,
        nodPhase: 0,
        baseY: 0,
        breathPhase: 0
    };

    // ---------------------------------------------------------------- 工具

    function setStatus(text, isError) {
        const el = state.statusEl;
        if (!el) return;
        el.style.display = text ? 'block' : 'none';
        el.textContent = text || '';
        el.style.cursor = isError ? 'pointer' : 'default';
        el.onclick = isError ? () => { state.initPromise = null; state.probedUrl = null; init(); } : null;
    }

    function loadScriptSeq(urls) {
        return new Promise((resolve, reject) => {
            let i = 0;
            const tryNext = () => {
                if (i >= urls.length) { reject(new Error('库加载失败')); return; }
                const s = document.createElement('script');
                s.src = urls[i++];
                s.onload = () => resolve();
                s.onerror = () => { s.remove(); tryNext(); };
                document.head.appendChild(s);
            };
            tryNext();
        });
    }

    async function loadLibByFetchEval(urls) {
        let lastErr = null;
        for (const u of urls) {
            try {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), 6000);
                const r = await fetch(u, { cache: 'no-cache', signal: ctrl.signal });
                clearTimeout(timer);
                if (!r.ok) continue;
                const code = await r.text();
                (0, eval)(code);
                return true;
            } catch (e) { lastErr = e; }
        }
        throw lastErr || new Error('fetch-eval 失败');
    }

    function pluginOk() {
        return !!(window.PIXI && window.PIXI.live2d && window.PIXI.live2d.Live2DModel);
    }

    /** 模型备用加载通道：fetch 全部资源转 data: URL */
    async function loadModelFallback(modelUrl) {
        const L2D = window.PIXI.live2d;
        if (!L2D || !L2D.ModelSettings) throw new Error('插件未就绪');
        const base = String(modelUrl).split('?')[0];
        const baseDir = base.substring(0, base.lastIndexOf('/') + 1);
        const cache = {};
        async function dataUrl(rel) {
            if (!rel) return rel;
            if (cache[rel]) return cache[rel];
            const r = await fetch(baseDir + rel);
            if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + rel);
            if (/\.json$/.test(rel)) {
                const t2 = await r.text();
                const u2 = 'data:application/json;charset=utf-8,' + encodeURIComponent(t2);
                cache[rel] = u2;
                return u2;
            }
            const bytes = new Uint8Array(await r.arrayBuffer());
            let bin = '';
            for (let i = 0; i < bytes.length; i += 32768) {
                bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
            }
            const mime = /\.png$/.test(rel) ? 'image/png' : 'application/octet-stream';
            const u3 = 'data:' + mime + ';base64,' + btoa(bin);
            cache[rel] = u3;
            return u3;
        }
        const r0 = await fetch(modelUrl);
        if (!r0.ok) throw new Error('settings HTTP ' + r0.status);
        const s = JSON.parse(await r0.text());
        s.model = await dataUrl(s.model);
        s.url = s.model;
        for (let i = 0; i < (s.textures || []).length; i++) s.textures[i] = await dataUrl(s.textures[i]);
        if (s.physics) s.physics = await dataUrl(s.physics);
        if (s.pose) s.pose = await dataUrl(s.pose);
        for (const e of (s.expressions || [])) { if (e && e.file) e.file = await dataUrl(e.file); }
        for (const g of Object.keys(s.motions || {})) {
            for (const m of (s.motions[g] || [])) { if (m && m.file) m.file = await dataUrl(m.file); }
        }
        return await L2D.Live2DModel.from(s);
    }

    function selectedModelName() {
        let name = '';
        try { name = localStorage.getItem('LIVE2D_MODEL') || ''; } catch (e) {}
        return MODELS[name] ? name : 'shizuku';
    }

    function setMouseFollow(on) {
        try {
            const m = state.model;
            if (!m) return;
            if (on) {
                if (!m.autoInteract) m.autoInteract = true;
                if (m.registerInteraction && state.app && state.app.renderer && state.app.renderer.plugins && state.app.renderer.plugins.interaction) {
                    m.registerInteraction(state.app.renderer.plugins.interaction);
                }
            } else {
                if (m.autoInteract) m.autoInteract = false;
                if (m.unregisterInteraction) m.unregisterInteraction();
                if (m.internalModel && m.internalModel.focusController) m.internalModel.focusController.focus(0, 0, true);
            }
        } catch (e) {}
    }

    function setParam(name, v) {
        try {
            const m = state.model;
            if (!m || !m.internalModel || !m.internalModel.coreModel) return;
            const core = m.internalModel.coreModel;
            if (core.setParamFloat) core.setParamFloat(name, Math.max(-30, Math.min(30, Number(v) || 0)));
        } catch (e) {}
    }

    // ---------------------------------------------------------------- 初始化

    async function ensureLibs() {
        const groups = [
            [() => !window.PIXI, SCRIPT_URLS[0]],
            [() => !window.Live2D, SCRIPT_URLS[1]],
            [() => !pluginOk(), SCRIPT_URLS[2]]
        ];
        for (const [need, urls] of groups) {
            if (!need()) continue;
            try { await loadScriptSeq(urls); } catch (e) {}
            if (need()) { try { await loadLibByFetchEval(urls); } catch (e) {} }
        }
        if (!window.PIXI || !window.Live2D || !pluginOk()) {
            throw new Error('PIXI:' + !!window.PIXI + '｜Live2D核心:' + !!window.Live2D + '｜Live2DModel:' + pluginOk());
        }
    }

    async function probeModelUrl(name) {
        if (state.probedUrl) return state.probedUrl;
        const cfg = MODELS[name];
        const urls = [cfg.url].concat(cfg.fallbacks || []);
        const seen = {};
        for (const u of urls) {
            if (seen[u]) continue;
            seen[u] = 1;
            try {
                const r = await fetch(u, { method: 'GET', headers: { Range: 'bytes=0-0' } });
                if (r.ok || r.status === 206) { state.probedUrl = u; return u; }
            } catch (e) {}
        }
        throw new Error('模型地址不可用');
    }

    function fitModel() {
        try {
            const stage = state.stage;
            const model = state.model;
            if (!stage || !model) return;
            const w = stage.clientWidth;
            const h = stage.clientHeight;
            if (!w || !h || h < 40) { setTimeout(fitModel, 150); return; }
            const avail = Math.max(90, h - 14);
            const scale = Math.min(avail / (model.height || 1), avail / (model.width || 1));
            model.scale.set(scale);
            model.anchor.set(0.5, 0.5);
            model.x = w / 2;
            state.baseY = h / 2;
            model.y = state.baseY;
        } catch (e) {}
    }

    function startAnimLoop() {
        // 呼吸浮动 + 嘴型平滑 + 听态点头，都挂在 PIXI ticker 上
        state.app.ticker.add(() => {
            const model = state.model;
            if (!model) return;
            state.breathPhase += 0.025;
            state.nodPhase += 0.06;

            // 嘴型平滑（音量突变不跳变）
            state.mouthCurrent += (state.mouthTarget - state.mouthCurrent) * 0.35;
            if (state.mouthCurrent < 0.01) state.mouthCurrent = 0;
            setParam('PARAM_MOUTH_OPEN_Y', state.mouthCurrent);

            // 听态：身体前倾 + 轻轻点头；说话：直立直视
            if (state.listening && !state.speaking) {
                const nod = Math.sin(state.nodPhase * 2.2) * 5;
                setParam('PARAM_ANGLE_X', -4 + nod);          // 前倾+点头
                setParam('PARAM_ANGLE_Z', Math.sin(state.nodPhase * 1.1) * 2);
                model.y = state.baseY + Math.sin(state.breathPhase) * 2 + 6;
            } else if (state.speaking) {
                setParam('PARAM_ANGLE_X', 0);
                setParam('PARAM_ANGLE_Z', 0);
                model.y = state.baseY + Math.sin(state.breathPhase) * 1.5;
            } else {
                setParam('PARAM_ANGLE_X', 0);
                setParam('PARAM_ANGLE_Z', 0);
                model.y = state.baseY + Math.sin(state.breathPhase) * 3;
            }
        });

        // 待机动作循环（自带眨眼、甩头等）
        (async function idleLoop() {
            while (true) {
                if (state.model && state.idlePaused) {
                    await new Promise((r) => setTimeout(r, 200));
                    continue;
                }
                try {
                    const m = state.model ? state.model.motion('idle') : null;
                    if (m) await m.play();
                    await new Promise((r) => setTimeout(r, 900));
                } catch (e) {
                    await new Promise((r) => setTimeout(r, 2000));
                }
            }
        })();
    }

    async function init(stage, statusEl) {
        if (state.initPromise) return state.initPromise;
        state.stage = stage;
        state.statusEl = statusEl;
        state.initPromise = (async () => {
            try {
                setStatus('⏳ 数字人加载中…');
                if (location.protocol === 'file:') {
                    throw new Error('本地文件模式无法加载模型，请通过 http://localhost:3002 访问');
                }
                // 清理旧画布
                if (state.app) { try { state.app.destroy(true, { children: true }); } catch (e) {} state.app = null; }
                state.model = null;
                state.ready = false;
                state.failed = false;
                stage.querySelectorAll('canvas').forEach((c) => c.remove());

                await ensureLibs();
                const name = selectedModelName();
                const modelUrl = await probeModelUrl(name);

                state.app = new PIXI.Application({
                    backgroundAlpha: 0,
                    width: stage.clientWidth || 400,
                    height: stage.clientHeight || 300,
                    antialias: true
                });
                stage.appendChild(state.app.view);

                let model = null;
                try {
                    model = await window.PIXI.live2d.Live2DModel.from(modelUrl);
                } catch (e1) {
                    model = await loadModelFallback(modelUrl);
                }
                state.app.stage.addChild(model);
                state.model = model;
                fitModel();
                state.ready = true;
                setStatus(null);

                startAnimLoop();
                window.addEventListener('resize', fitModel);
                // 模型重建时把行为状态重新应用
                applyBehavior();
            } catch (e) {
                console.warn('[live2d-teacher] 加载失败', e);
                state.failed = true;
                state.ready = false;
                if (state.app) { try { state.app.destroy(true, { children: true }); } catch (e2) {} state.app = null; }
                state.model = null;
                stage.querySelectorAll('canvas').forEach((c) => c.remove());
                setStatus('⚠️ 数字人加载失败：' + String((e && e.message) || e) + '（点击重试）', true);
            }
        })();
        return state.initPromise;
    }

    function applyBehavior() {
        setMouseFollow(!state.speaking && !state.listening);
        state.idlePaused = state.speaking || state.listening;
    }

    function setModel(name) {
        if (!MODELS[name]) name = 'shizuku';
        try { localStorage.setItem('LIVE2D_MODEL', name); } catch (e) {}
        state.probedUrl = null;
        state.initPromise = null;
        init(state.stage, state.statusEl);
    }

    window.Live2DTeacher = {
        init,
        setModel,
        setSpeaking(v) {
            state.speaking = Boolean(v);
            if (!state.ready) return;
            applyBehavior();
            if (!state.speaking) state.mouthTarget = 0;
        },
        setMouth(v) {
            state.mouthTarget = Math.max(0, Math.min(1, Number(v) || 0));
        },
        setListening(v) {
            state.listening = Boolean(v);
            if (!state.ready) return;
            applyBehavior();
        },
        get ready() { return state.ready; },
        get failed() { return state.failed; }
    };
})();
