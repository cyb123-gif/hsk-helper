// ============================================================================
// ai-chat.js — AI 口语陪练页面逻辑（TRTC Web SDK v5）
//
// 流程：
//   1. POST /api/status   检查服务端配置；
//   2. 开始对话：POST /api/user-sig 取学生 UserSig → 用 TRTC v5 进房、
//      开麦 → POST /api/start 让 AI 老师进房（ASR+LLM+TTS 全托管）；
//   3. 实时音量回调驱动卡通头像嘴型（数字人视频流到位后自动切换到视频位）；
//   4. 结束：POST /api/stop + 退房。
//
// 依赖：TRTC Web SDK v5（CDN 官方地址，页面已引入；离线环境需自行下载）。
// ============================================================================
'use strict';

(() => {
    const $ = (sel) => document.querySelector(sel);

    const elStatus = $('#status-line');
    const elStart = $('#btn-start');
    const elStop = $('#btn-stop');
    const elPush = $('#btn-push');
    const elPushText = $('#push-text');
    const elMeterLocal = $('#meter-local');
    const elMeterRemote = $('#meter-remote');
    const elFace = $('#avatar-face');
    const elVideoSlot = $('#avatar-video-slot');
    const elRemoteVideo = $('#remote-video');
    const elStageLabel = $('#stage-label');

    const state = {
        trtc: null,
        inRoom: false,
        taskId: null,
        userId: null,
        roomId: null,
        remoteUserId: null,
        hasRemoteVideo: false,
        stopping: false
    };

    const EV = window.TRTC ? window.TRTC.EVENT : {};
    const TYPE = window.TRTC ? window.TRTC.TYPE : {};

    // ---------------------------------------------------------------- UI 工具

    function setStatus(text, kind) {
        elStatus.textContent = text;
        elStatus.className = 'status-line' + (kind ? ` ${kind}` : '');
    }

    function setButtons() {
        elStart.disabled = state.inRoom;
        elStop.disabled = !state.inRoom;
        elPush.disabled = !state.inRoom || !state.taskId;
    }

    function setMeter(el, volume) {
        el.style.width = Math.min(100, Math.max(0, volume)) + '%';
    }

    /** 远端音量驱动卡通头像 */
    let mouthTimer = null;
    function driveAvatar(volume) {
        const speaking = volume > 6;
        elFace.classList.toggle('speaking', speaking);
        const scale = speaking ? 0.5 + Math.min(1, volume / 100) * 0.9 : 0.35;
        const mouth = $('#mouth');
        if (mouth) mouth.style.transform = `translateX(-50%) scaleY(${scale})`;
        clearTimeout(mouthTimer);
        mouthTimer = setTimeout(() => {
            elFace.classList.remove('speaking');
            const m = $('#mouth');
            if (m) m.style.transform = 'translateX(-50%) scaleY(0.35)';
        }, 180);
    }

    // ---------------------------------------------------------------- API 调用

    async function api(path, body) {
        const res = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : '{}'
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
            throw new Error(data.error || `HTTP ${res.status}`);
        }
        return data;
    }

    async function apiGet(path) {
        const res = await fetch(path);
        return res.json();
    }

    // ---------------------------------------------------------------- TRTC 事件

    function bindTrtcEvents(trtc) {
        trtc.on(EV.REMOTE_AUDIO_AVAILABLE || 'remote-audio-available', async ({ userId }) => {
            state.remoteUserId = userId;
            try {
                await trtc.startRemoteAudio({ userId });
                setStatus('已接通老师的声音，可以直接开口说话。', 'ok');
            } catch (e) {
                setStatus('订阅老师声音失败：' + e.message, 'error');
            }
        });

        trtc.on(EV.REMOTE_AUDIO_UNAVAILABLE || 'remote-audio-unavailable', () => {
            state.remoteUserId = null;
        });

        // 数字人视频流到位后自动切换（AvatarConfig 加白后生效）
        trtc.on(EV.REMOTE_VIDEO_AVAILABLE || 'remote-video-available', async ({ userId, streamType }) => {
            try {
                await trtc.startRemoteVideo({ userId, streamType, view: elRemoteVideo });
                elVideoSlot.classList.remove('hidden');
                elFace.classList.add('hidden');
                elStageLabel.textContent = 'AI 汉语老师 · 数字人';
                state.hasRemoteVideo = true;
            } catch (e) { /* 视频流订阅失败不阻塞语音 */ }
        });

        trtc.on(EV.AUDIO_VOLUME || 'audio-volume', (event) => {
            const result = event?.result ?? [];
            let localVolume = 0;
            let remoteVolume = 0;
            for (const item of result) {
                const vol = Number(item.volume ?? 0);
                if (item.userId === state.userId) localVolume = Math.max(localVolume, vol);
                else if (item.userId && item.userId !== '') remoteVolume = Math.max(remoteVolume, vol);
            }
            setMeter(elMeterLocal, localVolume);
            setMeter(elMeterRemote, remoteVolume);

            // 听态反应：你说话（老师没在说）→ 前倾点头、眼神聚焦；老师说话 → 嘴型动画
            const listening = !state.hasRemoteVideo && localVolume > 6 && remoteVolume <= 6;
            const l2d = window.Live2DTeacher;
            if (l2d && l2d.ready) {
                // Live2D 数字人：音量驱动嘴型 + 听态点头
                l2d.setSpeaking(remoteVolume > 6);
                l2d.setMouth(remoteVolume / 100);
                l2d.setListening(listening);
            } else {
                // 兜底卡通头像
                elFace.classList.toggle('listening', listening);
            }
            if (!state.hasRemoteVideo) {
                if (listening) elStageLabel.textContent = '老师正在听你说…';
                else if (remoteVolume > 6) elStageLabel.textContent = '老师正在说…';
                else elStageLabel.textContent = 'AI 汉语老师 · 小语';
                driveAvatar(remoteVolume);
            }
        });

        trtc.on(EV.CONNECTION_STATE_CHANGED || 'connection-state-changed', (event) => {
            const s = event?.state;
            if (s === 'CONNECTED') setStatus('已进入房间，正在呼叫 AI 老师…', 'active');
            else if (s === 'RECONNECTING') setStatus('网络波动，正在重连…', 'active');
            else if (s === 'DISCONNECTED' && state.inRoom && !state.stopping) {
                setStatus('连接已断开。', 'error');
                resetLocal();
            }
        });

        trtc.on(EV.ERROR || 'error', (error) => {
            setStatus('出错：' + (error?.message || error?.code || '未知错误'), 'error');
        });
    }

    // ---------------------------------------------------------------- 开始 / 结束

    async function start() {
        if (!window.TRTC) {
            setStatus('TRTC SDK 加载失败：请检查网络（需要访问 web.sdk.qcloud.com）。', 'error');
            return;
        }
        if (state.inRoom) return;
        state.stopping = false;
        setStatus('正在连接…', 'active');

        try {
            // 1. 取学生 UserSig
            const sigData = await api('/api/user-sig', {});
            state.userId = sigData.userId;
            state.roomId = `xuehanyu-${Date.now().toString(36)}`;

            // 2. 进房 + 开麦
            const trtc = TRTC.create();
            state.trtc = trtc;
            bindTrtcEvents(trtc);
            await trtc.enterRoom({
                sdkAppId: sigData.sdkAppId,
                userId: sigData.userId,
                userSig: sigData.userSig,
                strRoomId: state.roomId,
                scene: 'rtc'
            });
            state.inRoom = true;
            setButtons();

            await trtc.startLocalAudio();
            try {
                await trtc.enableAudioVolumeEvaluation({ interval: 100, enableInBackground: true });
            } catch (e) { /* 音量回调失败不影响对话 */ }

            // 3. 让 AI 老师进房
            setStatus('AI 老师正在进入房间…', 'active');
            const startData = await api('/api/start', { roomId: state.roomId, userId: state.userId });
            state.taskId = startData.taskId;
            setButtons();
            setStatus('已开始！直接开口和老师说话吧（可以随时打断）。', 'ok');
        } catch (e) {
            setStatus('启动失败：' + e.message, 'error');
            await cleanupRoom();
        }
    }

    async function stop() {
        if (!state.inRoom) return;
        state.stopping = true;
        setStatus('正在结束对话…', 'active');
        try {
            if (state.taskId) {
                await api('/api/stop', { taskId: state.taskId }).catch(() => {});
            }
        } catch (e) { /* 停止失败不阻塞退房 */ }
        await cleanupRoom();
        setStatus('对话已结束。', 'ok');
    }

    async function cleanupRoom() {
        const trtc = state.trtc;
        state.inRoom = false;
        state.taskId = null;
        state.remoteUserId = null;
        setButtons();
        setMeter(elMeterLocal, 0);
        setMeter(elMeterRemote, 0);
        elFace.classList.remove('speaking');
        elFace.classList.remove('listening');
        elVideoSlot.classList.add('hidden');
        elStageLabel.textContent = 'AI 汉语老师 · 小语';
        state.hasRemoteVideo = false;
        const l2d = window.Live2DTeacher;
        if (l2d && l2d.ready) {
            l2d.setSpeaking(false);
            l2d.setMouth(0);
            l2d.setListening(false);
            elFace.classList.add('hidden');           // Live2D 正常，不用卡通脸
        } else if (l2d && l2d.failed) {
            elFace.classList.remove('hidden');        // Live2D 失败，用卡通脸兜底
        }
        if (trtc) {
            try { await trtc.stopLocalAudio(); } catch (e) {}
            try { await trtc.exitRoom(); } catch (e) {}
            try { trtc.destroy(); } catch (e) {}
            state.trtc = null;
        }
    }

    function resetLocal() {
        // 断线兜底：不清除 taskId 的服务端任务（由 MaxIdleTime 自动回收）
        state.inRoom = false;
        setButtons();
    }

    // ---------------------------------------------------------------- 推文本

    async function pushText() {
        const text = elPushText.value.trim();
        if (!text || !state.taskId) return;
        try {
            await api('/api/push', { taskId: state.taskId, text, interrupt: true });
            elPushText.value = '';
        } catch (e) {
            setStatus('发送失败：' + e.message, 'error');
        }
    }

    // ---------------------------------------------------------------- 启动检查

    async function checkStatus() {
        try {
            const status = await apiGet('/api/status');
            if (!status.ready) {
                const missing = [];
                if (!status.trtc?.ready) missing.push('trtc-config.txt（TRTC SDKAppID/SecretId/SecretKey）');
                if (!status.tts?.ready) missing.push('tencent-keys.txt（腾讯云语音合成）');
                if (!status.llm?.ready) missing.push('api-key.txt（DeepSeek）');
                setStatus('服务未配置齐全，缺少：' + missing.join('、') + '。', 'error');
                elStart.disabled = true;
                return;
            }
            setStatus('服务就绪：语音识别 + ' + status.llm.model + ' + 腾讯云音色。点「开始对话」即可。', 'ok');
            if (status.avatar?.enabled) {
                elStageLabel.textContent = 'AI 汉语老师 · 数字人模式';
            }
        } catch (e) {
            setStatus('无法连接服务端：' + e.message, 'error');
            elStart.disabled = true;
        }
    }

    // ---------------------------------------------------------------- Live2D 头像

    function initAvatar() {
        const stage = $('#live2d-stage');
        const l2d = window.Live2DTeacher;
        if (!stage || !l2d) {
            elFace.classList.remove('hidden');
            return;
        }
        l2d.init(stage, $('#live2d-status')).then(() => {
            if (l2d.ready) {
                elFace.classList.add('hidden');
                const fb = $('#live2d-fallback');
                if (fb) fb.style.display = 'none';
            } else {
                elFace.classList.remove('hidden');
            }
        }).catch(() => {
            elFace.classList.remove('hidden');
        });
        const sel = $('#live2d-model-select');
        if (sel && !sel._avatarBound) {
            sel._avatarBound = true;
            sel.addEventListener('change', () => l2d.setModel(sel.value));
        }
    }

    function init() {
        elStart.addEventListener('click', start);
        elStop.addEventListener('click', stop);
        elPush.addEventListener('click', pushText);
        elPushText.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') pushText();
        });
        initAvatar();
        checkStatus();
    }

    init();
})();
