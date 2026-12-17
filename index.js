/**
 * Auto-Send Queue (自动发送队列) for TauriTavern (Android / Desktop) & SillyTavern
 *
 * Features:
 * - Pre-compose multiple messages (single, batch-split by newline, or 1-tap from saved presets)
 * - Auto-sends the next queued message after AI finishes replying
 * - Fully customizable error detection rules + safety circuit-breakers
 * - Saved Common Messages (常用消息) with 1-tap enqueue
 * - Per-chat queue persistence via TauriTavern `api.chat.current.handle().store` (fallback: localStorage)
 * - Tabbed mobile-first UI (prevents long queues from pushing/occluding controls)
 */

const EXT_NAMESPACE = 'tt-auto-send-queue';
const EXT_VERSION = '1.2.0';
const SETTINGS_STORAGE_KEY = `${EXT_NAMESPACE}:settings:v1`;
const PRESETS_STORAGE_KEY = `${EXT_NAMESPACE}:presets:v1`;
const FALLBACK_QUEUE_PREFIX = `${EXT_NAMESPACE}:queue:`;

const DEFAULT_ERROR_RULES = [
    '[API 错误]',
    '[API Error]',
    '响应读取中断：网络连接可能不稳定',
    '目标服务提前断开了连接',
    'Failed to fetch',
].join('\n');

const DEFAULT_SETTINGS = {
    delaySeconds: 2.5,
    pauseOnError: true,
    checkEmptyReply: true,
    checkSystemErrorFlag: true,
    errorRulesText: DEFAULT_ERROR_RULES,
    notifyOnComplete: true,
    keepAwake: true,
    /** @type {'banner' | 'auto_save' | 'off'} */
    onCompleteExportMode: 'banner',
};

const state = {
    /** @type {'idle' | 'running' | 'cooldown' | 'paused'} */
    status: 'idle',
    pauseReason: '',
    pausedByError: false,
    /** @type {'queue' | 'presets' | 'settings'} */
    activeTab: 'queue',
    /** @type {Array<{ id: string, text: string, createdAt: number }>} */
    queue: [],
    /** @type {Array<{ id: string, label: string, text: string, createdAt: number }>} */
    presets: [],
    editingId: null,
    editingPresetId: null,
    composerCaret: null,
    isGenerating: false,
    stoppedByUser: false,
    dispatchSawActivity: false,
    sawGeneratingThisTurn: false,
    turnFinishPending: false,
    eventsBound: false,
    dispatchWatchdogId: null,
    runHeartbeatId: null,
    sentInRunCount: 0,
    cooldownEndAt: 0,
    cooldownTimerId: null,
    cooldownTickId: null,
    wakeLock: null,
    currentChatKey: null,
    cachedExport: null,
    exportBusy: false,
    settings: { ...DEFAULT_SETTINGS },
    panelOpen: false,
};

const ui = {
    enqueueBtn: null,
    openBtn: null,
    badge: null,
    fab: null,
    fabBadge: null,
    overlay: null,
    statusPill: null,
    subtitle: null,
    toggleRunBtn: null,
    sendNowBtn: null,
    exportShareTopBtn: null,
    clearBtn: null,
    delayInput: null,
    tabBtns: {},
    tabPanes: {},
    // Queue tab
    quickChipsWrap: null,
    quickChipsEl: null,
    composerInput: null,
    addBtn: null,
    batchAddBtn: null,
    saveAsPresetBtn: null,
    listCount: null,
    listEl: null,
    // Presets tab
    presetLabelInput: null,
    presetTextInput: null,
    presetAddBtn: null,
    presetListCount: null,
    presetListEl: null,
    // Settings tab
    pauseOnErrorInput: null,
    checkEmptyInput: null,
    checkSysFlagInput: null,
    errorRulesInput: null,
    resetRulesBtn: null,
    notifyInput: null,
    keepAwakeInput: null,
    onCompleteExportSelect: null,
    exportBannerEl: null,
    // Toast
    toastEl: null,
    toastTimer: null,
};

// ---------------------------------------------------------------------------
// Helpers & Environment Adapters
// ---------------------------------------------------------------------------

function getSTContext() {
    try {
        return globalThis.SillyTavern?.getContext?.() ?? null;
    } catch {
        return null;
    }
}

function getTTChatApi() {
    try {
        return window.__TAURITAVERN__?.api?.chat ?? null;
    } catch {
        return null;
    }
}

function getCurrentChatKey() {
    const ttChat = getTTChatApi();
    try {
        const ref = ttChat?.current?.ref?.();
        if (ref) {
            if (ref.kind === 'character') {
                return `char:${ref.characterId ?? ''}:${ref.fileName ?? ''}`;
            }
            if (ref.kind === 'group') {
                return `group:${ref.chatId ?? ''}`;
            }
        }
    } catch {
        // Fallback below
    }

    const ctx = getSTContext();
    try {
        const chatId = ctx?.getCurrentChatId?.() ?? ctx?.chatId;
        if (chatId) return `st:${chatId}`;
        if (ctx?.groupId) return `st-group:${ctx.groupId}`;
        if (ctx?.characterId !== undefined && ctx?.characterId !== null) {
            return `st-char:${ctx.characterId}`;
        }
    } catch {
        // Ignore
    }
    return 'default';
}

function genId() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function clampDelay(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return DEFAULT_SETTINGS.delaySeconds;
    return Math.min(60, Math.max(0.5, Math.round(num * 10) / 10));
}

function summarizeLabel(label, text, maxLen = 18) {
    const cleanLabel = (label || '').trim();
    if (cleanLabel) return cleanLabel;
    const singleLine = (text || '').replace(/\s+/g, ' ').trim();
    return singleLine.length > maxLen ? `${singleLine.slice(0, maxLen)}…` : singleLine;
}

function isStopButtonVisible() {
    const stopBtn = document.getElementById('mes_stop');
    if (!stopBtn || stopBtn.classList.contains('displayNone')) return false;
    const style = window.getComputedStyle(stopBtn);
    return style.display !== 'none' && style.visibility !== 'hidden';
}

function isCurrentlyGenerating() {
    if (document.body?.dataset?.generating === 'true') {
        return true;
    }

    const stopBtn = document.getElementById('mes_stop');
    if (stopBtn) {
        if (isStopButtonVisible()) {
            return true;
        }
        state.isGenerating = false;
        return false;
    }

    return state.isGenerating;
}

function showToast(message, durationMs = 2400) {
    if (!ui.toastEl) return;
    ui.toastEl.textContent = message;
    ui.toastEl.classList.add('ttaq-show');
    if (ui.toastTimer) clearTimeout(ui.toastTimer);
    ui.toastTimer = setTimeout(() => {
        ui.toastEl?.classList.remove('ttaq-show');
    }, durationMs);
}

// ---------------------------------------------------------------------------
// Settings, Presets & Per-Chat Queue Persistence
// ---------------------------------------------------------------------------

function loadSettings() {
    try {
        const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            let errorRulesText =
                typeof parsed.errorRulesText === 'string'
                    ? parsed.errorRulesText
                    : DEFAULT_ERROR_RULES;

            // Migrate legacy v1.0.4 customErrorKeywords if present
            if (
                typeof parsed.errorRulesText !== 'string' &&
                typeof parsed.customErrorKeywords === 'string' &&
                parsed.customErrorKeywords.trim()
            ) {
                const extra = parsed.customErrorKeywords
                    .split(/[,，\r\n]+/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                if (extra.length > 0) {
                    errorRulesText = `${DEFAULT_ERROR_RULES}\n${extra.join('\n')}`;
                }
            }

            state.settings = {
                ...DEFAULT_SETTINGS,
                ...parsed,
                delaySeconds: clampDelay(parsed.delaySeconds),
                errorRulesText,
            };
        }
    } catch (err) {
        console.warn(`[${EXT_NAMESPACE}] Failed to load settings:`, err);
    }
}

function saveSettings() {
    try {
        localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(state.settings));
    } catch (err) {
        console.warn(`[${EXT_NAMESPACE}] Failed to save settings:`, err);
    }
}

function loadPresets() {
    try {
        const raw = localStorage.getItem(PRESETS_STORAGE_KEY);
        if (!raw) {
            state.presets = [];
            return;
        }
        const parsed = JSON.parse(raw);
        state.presets = Array.isArray(parsed)
            ? parsed
                  .filter((x) => x && typeof x.text === 'string' && x.text.trim().length > 0)
                  .map((x) => ({
                      id: typeof x.id === 'string' ? x.id : genId(),
                      label: typeof x.label === 'string' ? x.label.trim() : '',
                      text: x.text,
                      createdAt: typeof x.createdAt === 'number' ? x.createdAt : Date.now(),
                  }))
            : [];
    } catch (err) {
        console.warn(`[${EXT_NAMESPACE}] Failed to load presets:`, err);
        state.presets = [];
    }
}

function savePresets() {
    try {
        localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(state.presets));
    } catch (err) {
        console.warn(`[${EXT_NAMESPACE}] Failed to save presets:`, err);
    }
}

async function loadQueueForCurrentChat() {
    const chatKey = getCurrentChatKey();
    state.currentChatKey = chatKey;
    let items = null;

    const ttChat = getTTChatApi();
    if (ttChat?.current?.handle) {
        try {
            const handle = ttChat.current.handle();
            if (handle?.store?.getJson) {
                const stored = await handle.store.getJson({
                    namespace: EXT_NAMESPACE,
                    key: 'queue',
                });
                if (Array.isArray(stored?.items)) {
                    items = stored.items;
                }
            }
        } catch {
            // Fallback to localStorage
        }
    }

    if (items === null) {
        try {
            const raw = localStorage.getItem(FALLBACK_QUEUE_PREFIX + chatKey);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) items = parsed;
            }
        } catch {
            items = [];
        }
    }

    state.queue = Array.isArray(items)
        ? items
              .filter((x) => x && typeof x.text === 'string' && x.text.trim().length > 0)
              .map((x) => ({
                  id: typeof x.id === 'string' ? x.id : genId(),
                  text: x.text,
                  createdAt: typeof x.createdAt === 'number' ? x.createdAt : Date.now(),
              }))
        : [];
}

async function saveQueueForCurrentChat() {
    const chatKey = state.currentChatKey || getCurrentChatKey();
    const payload = state.queue.map((x) => ({
        id: x.id,
        text: x.text,
        createdAt: x.createdAt,
    }));

    try {
        localStorage.setItem(FALLBACK_QUEUE_PREFIX + chatKey, JSON.stringify(payload));
    } catch {
        // Ignore quota errors
    }

    const ttChat = getTTChatApi();
    if (ttChat?.current?.handle) {
        try {
            const handle = ttChat.current.handle();
            if (handle?.store?.setJson) {
                await handle.store.setJson({
                    namespace: EXT_NAMESPACE,
                    key: 'queue',
                    value: { items: payload, updatedAt: Date.now() },
                });
            }
        } catch {
            // Ignore when no active chat handle
        }
    }
}

// ---------------------------------------------------------------------------
// WakeLock & Notifications
// ---------------------------------------------------------------------------

async function requestWakeLock() {
    if (!state.settings.keepAwake) return;
    if (!('wakeLock' in navigator) || !navigator.wakeLock?.request) return;
    if (state.wakeLock) return;
    try {
        state.wakeLock = await navigator.wakeLock.request('screen');
        state.wakeLock.addEventListener('release', () => {
            state.wakeLock = null;
        });
    } catch {
        // Safe to ignore
    }
}

async function releaseWakeLock() {
    if (!state.wakeLock) return;
    try {
        await state.wakeLock.release();
    } catch {
        // Ignore
    } finally {
        state.wakeLock = null;
    }
}

function triggerErrorNotice(reason) {
    showToast(`⚠ 检测到报错，队列已暂停：${reason}`, 5000);

    try {
        if (typeof window.toastr?.error === 'function') {
            window.toastr.error(reason, '自动发送队列已暂停', { timeOut: 6000 });
        }
    } catch {
        // Ignore
    }

    if (!state.settings.notifyOnComplete) return;

    try {
        if (typeof navigator.vibrate === 'function') {
            navigator.vibrate([240, 100, 240, 100, 380]);
        }
    } catch {
        // Ignore
    }

    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const now = ctx.currentTime;
        [0, 0.22].forEach((offset, i) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(i === 0 ? 440 : 330, now + offset);
            gain.gain.setValueAtTime(0.12, now + offset);
            gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.18);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + offset);
            osc.stop(now + offset + 0.19);
        });
    } catch {
        // Ignore autoplay restrictions
    }
}

// ---------------------------------------------------------------------------
// JSONL Export & Android System Share (to jsonl-reader)
// ---------------------------------------------------------------------------

function sanitizeFileName(name) {
    return String(name || '对话记录')
        .replace(/[\\/:*?"<>|\r\n]+/g, '_')
        .trim() || '对话记录';
}

async function buildCurrentChatJsonl() {
    const ctx = getSTContext();
    try {
        if (typeof ctx?.saveChatConditional === 'function') {
            await ctx.saveChatConditional();
        }
    } catch {
        // Ignore save errors and continue exporting
    }

    let ttRef = null;
    try {
        ttRef = getTTChatApi()?.current?.ref?.() ?? null;
    } catch {
        ttRef = null;
    }

    const isGroup = ttRef ? ttRef.kind === 'group' : Boolean(ctx?.groupId);
    const rawFile = String(
        ttRef?.fileName || ttRef?.chatId || ctx?.getCurrentChatId?.() || ctx?.chatId || '',
    )
        .replace(/\.jsonl$/i, '')
        .trim();

    const charObj =
        !isGroup && Array.isArray(ctx?.characters) && ctx?.characterId != null
            ? ctx.characters[ctx.characterId]
            : null;
    const avatarUrl = charObj?.avatar || ttRef?.characterId || '';
    const groupObj =
        isGroup && Array.isArray(ctx?.groups)
            ? ctx.groups.find((g) => String(g?.id) === String(ttRef?.chatId ?? ctx?.groupId))
            : null;
    const charName = String(groupObj?.name || charObj?.name || ctx?.name2 || '对话记录').trim() || '对话记录';

    let baseName = rawFile;
    if (!baseName) {
        baseName = charName;
    } else if (!baseName.toLowerCase().startsWith(charName.toLowerCase())) {
        baseName = `${charName} - ${baseName}`;
    }
    baseName = sanitizeFileName(baseName);

    // 1. Primary path: TauriTavern / SillyTavern official `/api/chats/export` (reads full history from Rust backend)
    if (rawFile) {
        try {
            const headers =
                typeof ctx?.getRequestHeaders === 'function'
                    ? ctx.getRequestHeaders()
                    : { 'Content-Type': 'application/json' };
            const body = {
                is_group: isGroup,
                avatar_url: isGroup ? undefined : avatarUrl,
                ch_name: isGroup ? undefined : charName,
                file: `${rawFile}.jsonl`,
                exportfilename: `${baseName}.jsonl`,
                format: 'jsonl',
            };
            const res = await fetch('/api/chats/export', {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
            });
            if (res.ok) {
                const data = await res.json();
                if (typeof data?.result === 'string' && data.result.trim().length > 0) {
                    return { baseName, jsonlText: data.result };
                }
            }
        } catch (err) {
            console.warn(`[${EXT_NAMESPACE}] /api/chats/export fallback to memory:`, err);
        }
    }

    // 2. Fallback path: serialize active context chat array to standard ST JSONL
    const chatArr = Array.isArray(ctx?.chat) ? ctx.chat.filter(Boolean) : [];
    if (chatArr.length === 0) {
        throw new Error('当前没有可导出的聊天消息');
    }
    const headerObj = {
        user_name: ctx?.name1 || 'User',
        character_name: charName,
        create_date: new Date().toISOString(),
        chat_metadata: ctx?.chat_metadata || {},
    };
    const lines = [JSON.stringify(headerObj), ...chatArr.map((m) => JSON.stringify(m))];
    return { baseName, jsonlText: lines.join('\n') };
}

function downloadJsonlFile(prepared) {
    const { baseName, jsonlText } = prepared;
    const fileName = `${baseName}.jsonl`;
    const blob = new Blob([jsonlText], { type: 'application/jsonl' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    // Keep object URL alive for 20s so TauriTavern's native staging bridge finishes reading bytes
    setTimeout(() => {
        a.remove();
        URL.revokeObjectURL(url);
    }, 20000);
}

function buildShareableFileCandidate(baseName, jsonlText) {
    if (typeof File !== 'function' || typeof navigator.share !== 'function') {
        return null;
    }
    // jsonl-reader accepts .jsonl, .json, and .txt in ACTION_SEND and strips /\.(jsonl|json|txt)$/i identically.
    // Chromium Android WebView's Web Share allowlist blocks some custom extensions/MIME types, so test in priority order.
    const candidates = [
        { name: `${baseName}.jsonl`, type: 'text/plain' },
        { name: `${baseName}.jsonl`, type: 'application/json' },
        { name: `${baseName}.jsonl`, type: 'application/octet-stream' },
        { name: `${baseName}.json`, type: 'application/json' },
        { name: `${baseName}.txt`, type: 'text/plain' },
    ];

    for (const c of candidates) {
        try {
            const file = new File([jsonlText], c.name, { type: c.type });
            if (typeof navigator.canShare !== 'function' || navigator.canShare({ files: [file] })) {
                return file;
            }
        } catch {
            // Try next candidate
        }
    }
    return null;
}

async function sharePreparedToReader(prepared) {
    const shareFile = buildShareableFileCandidate(prepared.baseName, prepared.jsonlText);
    if (shareFile) {
        try {
            await navigator.share({
                files: [shareFile],
                title: `${prepared.baseName}.jsonl`,
            });
            hideExportBanner();
            return;
        } catch (err) {
            if (err?.name === 'AbortError') {
                // User cancelled the Android share sheet
                return;
            }
            console.warn(`[${EXT_NAMESPACE}] navigator.share failed, falling back to save:`, err);
        }
    }

    // Fallback when Web Share API is unavailable or rejected (e.g. desktop or expired gesture)
    downloadJsonlFile(prepared);
    hideExportBanner();
    showToast('已调起文件保存面板，保存后可用阅读器打开');
}

async function exportAndShareCurrentChat() {
    if (state.exportBusy) return;
    state.exportBusy = true;
    try {
        const prepared = await buildCurrentChatJsonl();
        state.cachedExport = prepared;
        await sharePreparedToReader(prepared);
    } catch (err) {
        showToast(`导出失败：${err?.message || err}`, 3200);
    } finally {
        state.exportBusy = false;
    }
}

async function exportAndSaveCurrentChat() {
    if (state.exportBusy) return;
    state.exportBusy = true;
    try {
        const prepared = await buildCurrentChatJsonl();
        state.cachedExport = prepared;
        downloadJsonlFile(prepared);
        hideExportBanner();
    } catch (err) {
        showToast(`导出失败：${err?.message || err}`, 3200);
    } finally {
        state.exportBusy = false;
    }
}

function showExportBanner(prepared) {
    state.cachedExport = prepared;
    if (ui.exportBannerEl) {
        ui.exportBannerEl.classList.add('ttaq-show');
    }
}

function hideExportBanner() {
    if (ui.exportBannerEl) {
        ui.exportBannerEl.classList.remove('ttaq-show');
    }
}

async function handlePostCompletionExport() {
    const mode = state.settings.onCompleteExportMode || 'banner';
    if (mode === 'off') return;

    try {
        const prepared = await buildCurrentChatJsonl();
        state.cachedExport = prepared;
        if (mode === 'auto_save') {
            downloadJsonlFile(prepared);
        } else {
            showExportBanner(prepared);
        }
    } catch (err) {
        console.warn(`[${EXT_NAMESPACE}] Post-completion export prepare failed:`, err);
    }
}

function triggerCompletionNotice() {
    showToast('队列消息已全部发送并回复完成');
    handlePostCompletionExport();
    if (!state.settings.notifyOnComplete) return;

    try {
        if (typeof navigator.vibrate === 'function') {
            navigator.vibrate([120, 80, 160]);
        }
    } catch {
        // Ignore
    }

    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(660, now);
        osc.frequency.exponentialRampToValueAtTime(880, now + 0.14);
        gain.gain.setValueAtTime(0.08, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.3);
    } catch {
        // Ignore autoplay restrictions
    }
}

// ---------------------------------------------------------------------------
// Queue Engine (State Machine)
// ---------------------------------------------------------------------------

function clearCooldownTimers() {
    if (state.cooldownTimerId !== null) {
        clearTimeout(state.cooldownTimerId);
        state.cooldownTimerId = null;
    }
    if (state.cooldownTickId !== null) {
        clearInterval(state.cooldownTickId);
        state.cooldownTickId = null;
    }
    if (state.dispatchWatchdogId !== null) {
        clearTimeout(state.dispatchWatchdogId);
        state.dispatchWatchdogId = null;
    }
    state.cooldownEndAt = 0;
}

function stopRunHeartbeat() {
    if (state.runHeartbeatId !== null) {
        clearInterval(state.runHeartbeatId);
        state.runHeartbeatId = null;
    }
}

function startRunHeartbeat() {
    stopRunHeartbeat();
    state.runHeartbeatId = setInterval(() => {
        if (state.status !== 'running') {
            if (state.status !== 'cooldown') stopRunHeartbeat();
            return;
        }
        const generating = isCurrentlyGenerating();
        if (generating) {
            state.sawGeneratingThisTurn = true;
            state.dispatchSawActivity = true;
            return;
        }
        if (state.sawGeneratingThisTurn && !state.turnFinishPending) {
            handleGenerationFinished('heartbeat');
        }
    }, 1000);
}

function handleGenerationFinished(_source) {
    state.isGenerating = false;

    if (state.stoppedByUser) {
        state.stoppedByUser = false;
        state.sawGeneratingThisTurn = false;
        state.turnFinishPending = false;
        if (state.status === 'running' || state.status === 'cooldown') {
            setPaused('检测到手动停止生成');
        } else {
            renderUI();
        }
        return;
    }

    if (state.status !== 'running') {
        state.sawGeneratingThisTurn = false;
        renderUI();
        return;
    }

    if (state.turnFinishPending) return;
    state.turnFinishPending = true;
    state.sawGeneratingThisTurn = false;

    setTimeout(() => {
        state.turnFinishPending = false;
        if (state.status !== 'running') return;
        if (isCurrentlyGenerating()) {
            state.sawGeneratingThisTurn = true;
            return;
        }

        if (state.settings.pauseOnError) {
            const check = verifyLastAssistantReply();
            if (!check.ok) {
                setPaused(check.reason, { isError: true });
                return;
            }
        }

        if (state.queue.length === 0) {
            const hadSent = state.sentInRunCount > 0;
            setIdle();
            if (hadSent) {
                triggerCompletionNotice();
            }
            return;
        }

        scheduleNextAfterCooldown();
    }, 350);
}

function setPaused(reason, options = {}) {
    const isError = Boolean(options?.isError);
    clearCooldownTimers();
    stopRunHeartbeat();
    state.sawGeneratingThisTurn = false;
    state.turnFinishPending = false;
    state.status = state.queue.length > 0 || isError ? 'paused' : 'idle';
    state.pauseReason = reason || '';
    state.pausedByError = isError;
    releaseWakeLock();
    renderUI();
    if (isError) {
        triggerErrorNotice(reason || 'AI 回复异常');
    } else if (reason) {
        showToast(`队列已暂停：${reason}`, 3200);
    }
}

function setIdle() {
    clearCooldownTimers();
    stopRunHeartbeat();
    state.sawGeneratingThisTurn = false;
    state.turnFinishPending = false;
    state.status = 'idle';
    state.pauseReason = '';
    state.pausedByError = false;
    state.sentInRunCount = 0;
    releaseWakeLock();
    renderUI();
}

function startQueue() {
    if (state.queue.length === 0) {
        showToast('队列为空，请先添加待发送消息');
        return;
    }
    clearCooldownTimers();
    state.status = 'running';
    state.pauseReason = '';
    state.pausedByError = false;
    state.stoppedByUser = false;
    state.turnFinishPending = false;
    requestWakeLock();
    startRunHeartbeat();
    renderUI();

    if (isCurrentlyGenerating()) {
        state.sawGeneratingThisTurn = true;
        showToast('队列已启动，等待当前 AI 回复完成后自动发送');
    } else {
        dispatchNextQueuedMessage();
    }
}

function scheduleNextAfterCooldown() {
    clearCooldownTimers();
    if (state.status !== 'running' && state.status !== 'cooldown') return;
    if (state.queue.length === 0) {
        setIdle();
        return;
    }

    const delayMs = Math.round(clampDelay(state.settings.delaySeconds) * 1000);
    state.status = 'cooldown';
    state.cooldownEndAt = Date.now() + delayMs;
    renderUI();

    state.cooldownTickId = setInterval(() => {
        if (state.status !== 'cooldown') {
            clearCooldownTimers();
            return;
        }
        renderStatusOnly();
    }, 250);

    state.cooldownTimerId = setTimeout(() => {
        clearCooldownTimers();
        if (state.status !== 'cooldown') return;
        state.status = 'running';
        dispatchNextQueuedMessage();
    }, delayMs);
}

async function dispatchNextQueuedMessage() {
    if (state.queue.length === 0) {
        setIdle();
        return;
    }

    if (isCurrentlyGenerating()) {
        renderUI();
        return;
    }

    const textarea = document.getElementById('send_textarea');
    const sendBtn = document.getElementById('send_but');
    if (!textarea || !sendBtn) {
        setPaused('未找到聊天输入框，请先打开一个对话');
        return;
    }

    const nextItem = state.queue.shift();
    state.sentInRunCount += 1;
    state.dispatchSawActivity = false;
    state.sawGeneratingThisTurn = false;
    state.turnFinishPending = false;
    await saveQueueForCurrentChat();
    renderUI();

    const prevDraft = textarea.value;
    try {
        textarea.value = nextItem.text;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
        if (typeof window.$ === 'function') {
            window.$('#send_textarea').val(nextItem.text).trigger('input');
            window.$('#send_but').trigger('click');
        } else {
            sendBtn.click();
        }
    } catch (err) {
        state.queue.unshift(nextItem);
        state.sentInRunCount = Math.max(0, state.sentInRunCount - 1);
        await saveQueueForCurrentChat();
        setPaused(`触发发送失败: ${err?.message || err}`);
        return;
    }

    if (state.dispatchWatchdogId !== null) {
        clearTimeout(state.dispatchWatchdogId);
    }
    state.dispatchWatchdogId = setTimeout(async () => {
        state.dispatchWatchdogId = null;
        if (state.status !== 'running') return;
        if (state.dispatchSawActivity || isCurrentlyGenerating()) return;

        const ta = document.getElementById('send_textarea');
        if (ta && ta.value === nextItem.text) {
            ta.value = prevDraft;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        state.queue.unshift(nextItem);
        state.sentInRunCount = Math.max(0, state.sentInRunCount - 1);
        await saveQueueForCurrentChat();
        setPaused('未能触发发送，请确认已打开对话并连接 API');
    }, 2000);

    if (prevDraft) {
        setTimeout(() => {
            const ta = document.getElementById('send_textarea');
            if (ta && ta.value === '') {
                ta.value = prevDraft;
                ta.dispatchEvent(new Event('input', { bubbles: true }));
            }
        }, 80);
    }
}

// ---------------------------------------------------------------------------
// Customizable Error Detection
// ---------------------------------------------------------------------------

function parseRuleLine(line) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) {
        return null;
    }
    // Support /pattern/flags syntax for power users
    const regexMatch = /^\/(.+)\/([gimsuy]*)$/.exec(trimmed);
    if (regexMatch) {
        try {
            return { raw: trimmed, regex: new RegExp(regexMatch[1], regexMatch[2]) };
        } catch {
            // Invalid regex falls back to literal string match
        }
    }
    return { raw: trimmed, literal: trimmed };
}

function detectErrorInReplyText(text) {
    const rulesRaw = typeof state.settings.errorRulesText === 'string'
        ? state.settings.errorRulesText
        : '';
    if (!rulesRaw.trim()) return null;

    const lines = rulesRaw.split(/\r?\n/);
    for (const line of lines) {
        const rule = parseRuleLine(line);
        if (!rule) continue;
        if (rule.regex) {
            if (rule.regex.test(text)) {
                return `命中报错正则「${rule.raw}」`;
            }
        } else if (rule.literal && text.includes(rule.literal)) {
            return `命中报错词「${rule.literal}」`;
        }
    }
    return null;
}

function verifyLastAssistantReply() {
    const ctx = getSTContext();
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || chat.length === 0) {
        return { ok: true, reason: '' };
    }
    const last = chat[chat.length - 1];
    if (!last) {
        return { ok: true, reason: '' };
    }

    if (state.settings.checkEmptyReply) {
        if (last.is_user) {
            return { ok: false, reason: 'AI 未返回回复（接口可能超时或断开）' };
        }
        const text = typeof last.mes === 'string' ? last.mes.trim() : '';
        if (!text) {
            return { ok: false, reason: 'AI 返回了空内容' };
        }
    }

    if (state.settings.checkSystemErrorFlag) {
        if (last.is_system) {
            return { ok: false, reason: '最新消息为系统错误消息 (is_system)' };
        }
        if (last.extra?.error || last.extra?.api_error) {
            return { ok: false, reason: '检测到接口错误标记 (extra.error)' };
        }
    }

    const text = typeof last.mes === 'string' ? last.mes.trim() : '';
    if (text) {
        const errorHit = detectErrorInReplyText(text);
        if (errorHit) {
            return { ok: false, reason: errorHit };
        }
    }

    return { ok: true, reason: '' };
}

// ---------------------------------------------------------------------------
// SillyTavern Event Hooks
// ---------------------------------------------------------------------------

function bindDomGeneratingObserver() {
    if (!document.body || window.__TT_AUTO_QUEUE_BODY_OBSERVER__) return;
    let wasGenerating = document.body.dataset.generating === 'true';

    const observer = new MutationObserver(() => {
        const nowGenerating = document.body.dataset.generating === 'true';
        if (nowGenerating && !wasGenerating) {
            state.isGenerating = true;
            state.dispatchSawActivity = true;
            state.sawGeneratingThisTurn = true;
            renderUI();
        } else if (!nowGenerating && wasGenerating) {
            handleGenerationFinished('dom-observer');
        }
        wasGenerating = nowGenerating;
    });

    observer.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-generating'],
    });
    window.__TT_AUTO_QUEUE_BODY_OBSERVER__ = observer;
}

function bindSillyTavernEvents() {
    bindDomGeneratingObserver();

    if (state.eventsBound) return true;
    const ctx = getSTContext();
    const eventSource = ctx?.eventSource;
    const eventTypes = ctx?.event_types;
    if (!eventSource || !eventTypes) {
        return false;
    }

    state.eventsBound = true;

    eventSource.on(eventTypes.MESSAGE_SENT, () => {
        state.dispatchSawActivity = true;
    });

    eventSource.on(eventTypes.GENERATION_STARTED, () => {
        state.isGenerating = true;
        state.stoppedByUser = false;
        state.dispatchSawActivity = true;
        state.sawGeneratingThisTurn = true;
        if (state.status === 'cooldown') {
            clearCooldownTimers();
            state.status = 'running';
        }
        renderUI();
    });

    eventSource.on(eventTypes.GENERATION_STOPPED, () => {
        state.isGenerating = false;
        state.stoppedByUser = true;
        if (state.status === 'running' || state.status === 'cooldown') {
            setPaused('检测到手动停止生成');
        } else {
            renderUI();
        }
    });

    eventSource.on(eventTypes.GENERATION_ENDED, () => {
        handleGenerationFinished('event-generation-ended');
    });

    eventSource.on(eventTypes.CHAT_CHANGED, async () => {
        const wasActive = state.status === 'running' || state.status === 'cooldown';
        clearCooldownTimers();
        stopRunHeartbeat();
        state.isGenerating = false;
        state.stoppedByUser = false;
        state.sawGeneratingThisTurn = false;
        state.turnFinishPending = false;
        state.editingId = null;
        state.sentInRunCount = 0;
        state.cachedExport = null;
        hideExportBanner();

        await loadQueueForCurrentChat();
        state.status = state.queue.length > 0 && wasActive ? 'paused' : 'idle';
        state.pauseReason = state.status === 'paused' ? '已切换对话，队列自动暂停' : '';
        state.pausedByError = false;
        releaseWakeLock();
        renderUI();
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            if (state.status === 'running' || state.status === 'cooldown') {
                requestWakeLock();
            }
            if (state.status === 'running' && state.sawGeneratingThisTurn && !isCurrentlyGenerating()) {
                handleGenerationFinished('visibility-resume');
            }
        }
    });

    return true;
}

// ---------------------------------------------------------------------------
// Queue & Preset Manipulation Actions
// ---------------------------------------------------------------------------

async function addQueueItems(texts) {
    const cleaned = texts.map((t) => t.trim()).filter(Boolean);
    if (cleaned.length === 0) return 0;

    for (const text of cleaned) {
        state.queue.push({
            id: genId(),
            text,
            createdAt: Date.now(),
        });
    }
    await saveQueueForCurrentChat();
    renderUI();
    return cleaned.length;
}

async function enqueueFromMainTextarea() {
    const textarea = document.getElementById('send_textarea');
    const text = textarea?.value?.trim() || '';
    if (!text) {
        openPanel();
        return;
    }
    await addQueueItems([text]);
    textarea.value = '';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    showToast(`已加入队列（当前共 ${state.queue.length} 条）`);
}

async function moveItem(index, delta) {
    const target = index + delta;
    if (target < 0 || target >= state.queue.length) return;
    const [item] = state.queue.splice(index, 1);
    state.queue.splice(target, 0, item);
    await saveQueueForCurrentChat();
    renderUI();
}

async function moveItemToTop(index) {
    if (index <= 0 || index >= state.queue.length) return;
    const [item] = state.queue.splice(index, 1);
    state.queue.unshift(item);
    await saveQueueForCurrentChat();
    renderUI();
}

async function deleteItem(index) {
    if (index < 0 || index >= state.queue.length) return;
    state.queue.splice(index, 1);
    if (state.queue.length === 0 && (state.status === 'paused' || state.status === 'cooldown')) {
        setIdle();
    }
    await saveQueueForCurrentChat();
    renderUI();
}

async function clearQueue() {
    if (state.queue.length === 0) return;
    state.queue = [];
    state.editingId = null;
    setIdle();
    await saveQueueForCurrentChat();
    renderUI();
    showToast('队列已清空');
}

function addPreset(label, text) {
    const cleanText = (text || '').trim();
    if (!cleanText) return false;
    const cleanLabel = (label || '').trim();
    state.presets.push({
        id: genId(),
        label: cleanLabel,
        text: cleanText,
        createdAt: Date.now(),
    });
    savePresets();
    renderUI();
    return true;
}

function movePreset(index, delta) {
    const target = index + delta;
    if (target < 0 || target >= state.presets.length) return;
    const [item] = state.presets.splice(index, 1);
    state.presets.splice(target, 0, item);
    savePresets();
    renderUI();
}

function deletePreset(index) {
    if (index < 0 || index >= state.presets.length) return;
    state.presets.splice(index, 1);
    savePresets();
    renderUI();
}

function insertPresetIntoComposer(preset) {
    if (!preset?.text || !ui.composerInput) return;

    if (state.activeTab !== 'queue') {
        switchTab('queue');
    }

    const ta = ui.composerInput;
    const isFocused = document.activeElement === ta;
    let start = ta.value.length;
    let end = ta.value.length;

    if (isFocused && typeof ta.selectionStart === 'number' && typeof ta.selectionEnd === 'number') {
        start = ta.selectionStart;
        end = ta.selectionEnd;
    } else if (typeof state.composerCaret === 'number') {
        const clamped = Math.max(0, Math.min(ta.value.length, state.composerCaret));
        start = clamped;
        end = clamped;
    }

    const before = ta.value.slice(0, start);
    const after = ta.value.slice(end);
    ta.value = `${before}${preset.text}${after}`;

    const nextCaret = before.length + preset.text.length;
    state.composerCaret = nextCaret;
    if (isFocused) {
        try {
            ta.setSelectionRange(nextCaret, nextCaret);
        } catch {
            // Ignore
        }
    }

    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const name = summarizeLabel(preset.label, preset.text, 14);
    showToast(`已填入「${name}」，可继续拼接或选择整段/分条入队`, 1800);
}

// ---------------------------------------------------------------------------
// UI Construction & Rendering
// ---------------------------------------------------------------------------

function switchTab(tabName) {
    state.activeTab = tabName;
    for (const [key, btn] of Object.entries(ui.tabBtns)) {
        btn?.classList.toggle('is-active', key === tabName);
    }
    for (const [key, pane] of Object.entries(ui.tabPanes)) {
        pane?.classList.toggle('is-active', key === tabName);
    }
    renderUI();
}

function openPanel() {
    if (!ui.overlay) return;
    state.panelOpen = true;
    ui.overlay.classList.add('ttaq-open');
    renderUI();
}

function closePanel() {
    if (!ui.overlay) return;
    state.panelOpen = false;
    state.editingId = null;
    state.editingPresetId = null;
    ui.overlay.classList.remove('ttaq-open');
}

function buildPanelDOM() {
    const overlay = document.createElement('div');
    overlay.className = 'ttaq-overlay';
    overlay.id = 'ttaq_overlay';
    overlay.innerHTML = `
        <div class="ttaq-panel" role="dialog" aria-modal="true" aria-label="自动发送队列">
            <div class="ttaq-header">
                <div class="ttaq-title-wrap">
                    <div class="ttaq-title">
                        <span>自动发送队列 <small style="opacity:0.6;font-weight:400;">v${EXT_VERSION}</small></span>
                        <span class="ttaq-status-pill" id="ttaq_status_pill">空闲</span>
                    </div>
                    <div class="ttaq-subtitle" id="ttaq_subtitle">AI 回复完成后将自动发送下一条</div>
                </div>
                <button type="button" class="ttaq-close-btn" id="ttaq_close_btn" title="关闭">✕</button>
            </div>

            <div class="ttaq-controls">
                <button type="button" class="ttaq-btn ttaq-btn-primary" id="ttaq_toggle_run_btn">▶ 开始队列</button>
                <button type="button" class="ttaq-btn" id="ttaq_send_now_btn" title="立即发送队首消息">⏭ 立即发</button>
                <button type="button" class="ttaq-btn" id="ttaq_export_share_top_btn" title="导出当前对话并分享到《酒馆记录阅读器》">📤 发到阅读器</button>
                <button type="button" class="ttaq-btn ttaq-btn-danger" id="ttaq_clear_btn">🗑 清空</button>
                <label class="ttaq-inline-delay" title="AI 回复完成后等待多少秒发送下一条">
                    <span>间隔</span>
                    <input type="number" id="ttaq_delay_input" min="0.5" max="60" step="0.5" />
                    <span>秒</span>
                </label>
            </div>

            <div class="ttaq-tabs" role="tablist">
                <button type="button" class="ttaq-tab-btn is-active" data-tab="queue" id="ttaq_tab_btn_queue">📋 队列 (0)</button>
                <button type="button" class="ttaq-tab-btn" data-tab="presets" id="ttaq_tab_btn_presets">⭐ 常用消息 (0)</button>
                <button type="button" class="ttaq-tab-btn" data-tab="settings" id="ttaq_tab_btn_settings">⚙ 设置 & 报错</button>
            </div>

            <div class="ttaq-body">
                <!-- TAB 1: QUEUE -->
                <div class="ttaq-tab-pane is-active" id="ttaq_pane_queue">
                    <div class="ttaq-section ttaq-quick-bar" id="ttaq_quick_wrap">
                        <div class="ttaq-quick-header">
                            <span>⭐ 常用消息（点击追加到输入框，不换行）</span>
                            <button type="button" class="ttaq-link-btn" id="ttaq_goto_presets_btn">管理常用 →</button>
                        </div>
                        <div class="ttaq-chip-list" id="ttaq_quick_chips"></div>
                    </div>

                    <div class="ttaq-section ttaq-composer">
                        <textarea
                            class="ttaq-textarea"
                            id="ttaq_composer_input"
                            placeholder="输入或点击上方常用消息拼接内容…&#10;提示：自行按回车换行后，可点「按换行批量添加」分条入队，或点「整段加入」作为单条入队！"
                        ></textarea>
                        <div class="ttaq-composer-actions">
                            <div class="ttaq-composer-btns">
                                <button type="button" class="ttaq-btn ttaq-btn-accent ttaq-btn-sm" id="ttaq_add_btn">+ 整段加入(1条)</button>
                                <button type="button" class="ttaq-btn ttaq-btn-sm" id="ttaq_batch_add_btn">📑 按换行分条加入</button>
                                <button type="button" class="ttaq-btn ttaq-btn-sm" id="ttaq_save_as_preset_btn" title="把输入框里的内容保存为常用消息">⭐ 存为常用</button>
                                <button type="button" class="ttaq-btn ttaq-btn-sm" id="ttaq_clear_input_btn" title="清空当前输入框">清空输入</button>
                            </div>
                        </div>
                    </div>

                    <div class="ttaq-section">
                        <div class="ttaq-list-header">
                            <span id="ttaq_list_count">待发送消息 (0)</span>
                            <span class="ttaq-hint">按会话保存 · 第 1 条最先发送</span>
                        </div>
                        <div class="ttaq-list" id="ttaq_list"></div>
                    </div>
                </div>

                <!-- TAB 2: SAVED PRESETS -->
                <div class="ttaq-tab-pane" id="ttaq_pane_presets">
                    <div class="ttaq-section ttaq-composer">
                        <input
                            type="text"
                            class="ttaq-input"
                            id="ttaq_preset_label_input"
                            placeholder="按钮简称（可选，如：继续推进 / 心理描写）"
                        />
                        <textarea
                            class="ttaq-textarea"
                            id="ttaq_preset_text_input"
                            placeholder="输入要保存的常用消息完整内容…"
                        ></textarea>
                        <div class="ttaq-composer-actions">
                            <button type="button" class="ttaq-btn ttaq-btn-accent ttaq-btn-sm" id="ttaq_preset_add_btn">⭐ 保存到常用消息</button>
                            <span class="ttaq-hint">所有角色对话通用</span>
                        </div>
                    </div>

                    <div class="ttaq-section">
                        <div class="ttaq-list-header">
                            <span id="ttaq_preset_list_count">已保存常用消息 (0)</span>
                            <span class="ttaq-hint">点击「填入输入框」追加到编辑框（不换行）</span>
                        </div>
                        <div class="ttaq-list" id="ttaq_preset_list"></div>
                    </div>
                </div>

                <!-- TAB 3: SETTINGS & ERROR RULES -->
                <div class="ttaq-tab-pane" id="ttaq_pane_settings">
                    <div class="ttaq-section ttaq-card">
                        <div class="ttaq-card-title">📤 导出对话到《酒馆记录阅读器》</div>
                        <label class="ttaq-setting-row">
                            <span>队列跑完后导出动作</span>
                            <select class="ttaq-select" id="ttaq_complete_export_select">
                                <option value="banner">弹出「发到阅读器」快捷条（推荐）</option>
                                <option value="auto_save">自动弹出系统保存 .jsonl 面板</option>
                                <option value="off">不自动弹出（仅手动点按钮）</option>
                            </select>
                        </label>
                        <div class="ttaq-composer-btns">
                            <button type="button" class="ttaq-btn ttaq-btn-accent ttaq-btn-sm" id="ttaq_manual_share_btn">📤 立即分享到阅读器</button>
                            <button type="button" class="ttaq-btn ttaq-btn-sm" id="ttaq_manual_save_btn">💾 直接保存 .jsonl 文件</button>
                        </div>
                        <span class="ttaq-hint">提示：点「分享到阅读器」会直接拉起安卓系统分享，在分享列表长按《酒馆记录阅读器》置顶后，点一下即可直接导入并保留阅读进度！</span>
                    </div>

                    <div class="ttaq-section ttaq-card">
                        <div class="ttaq-card-title">基础与提醒设置</div>
                        <label class="ttaq-setting-row">
                            <span>全部发完 / 报错暂停时震动与提示音</span>
                            <input type="checkbox" id="ttaq_notify_input" />
                        </label>
                        <label class="ttaq-setting-row">
                            <span>运行中尝试保持屏幕常亮 (WakeLock)</span>
                            <input type="checkbox" id="ttaq_wakelock_input" />
                        </label>
                    </div>

                    <div class="ttaq-section ttaq-card">
                        <div class="ttaq-card-title">
                            <span>报错自动暂停与规则自定义</span>
                            <button type="button" class="ttaq-btn ttaq-btn-sm" id="ttaq_reset_rules_btn">恢复默认规则</button>
                        </div>
                        <label class="ttaq-setting-row">
                            <span>启用异常 / 报错自动暂停（总开关）</span>
                            <input type="checkbox" id="ttaq_pause_err_input" />
                        </label>
                        <label class="ttaq-setting-row">
                            <span>检测空回复 / 未收到 AI 回复</span>
                            <input type="checkbox" id="ttaq_check_empty_input" />
                        </label>
                        <label class="ttaq-setting-row">
                            <span>检测系统错误标记 (is_system / extra.error)</span>
                            <input type="checkbox" id="ttaq_check_sys_input" />
                        </label>
                        <div class="ttaq-setting-col">
                            <span>正文报错匹配规则（<strong>每行一条</strong>，可自由增删修改；误判的词直接删掉即可）：</span>
                            <textarea
                                class="ttaq-textarea ttaq-textarea-tall"
                                id="ttaq_error_rules_input"
                                placeholder="每行一条报错关键词；也支持 /正则/i 写法。留空则不匹配正文关键词。"
                            ></textarea>
                            <span class="ttaq-hint">提示：普通文本按包含匹配；如需正则请用 <code>/表达式/i</code> 包裹；以 <code>#</code> 开头的行会被忽略。</span>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `;

    document.body.appendChild(overlay);

    const toast = document.createElement('div');
    toast.className = 'ttaq-toast';
    toast.id = 'ttaq_toast';
    document.body.appendChild(toast);

    const exportBanner = document.createElement('div');
    exportBanner.className = 'ttaq-export-banner';
    exportBanner.id = 'ttaq_export_banner';
    exportBanner.innerHTML = `
        <span class="ttaq-export-banner-text">✅ 队列已完成！导出到阅读器？</span>
        <div class="ttaq-export-banner-actions">
            <button type="button" class="ttaq-btn ttaq-btn-primary ttaq-btn-sm" id="ttaq_banner_share_btn">📤 发到阅读器</button>
            <button type="button" class="ttaq-btn ttaq-btn-sm" id="ttaq_banner_save_btn" title="保存 .jsonl 到手机">💾</button>
            <button type="button" class="ttaq-btn ttaq-btn-sm" id="ttaq_banner_close_btn" title="关闭">✕</button>
        </div>
    `;
    document.body.appendChild(exportBanner);

    const fab = document.createElement('button');
    fab.type = 'button';
    fab.className = 'ttaq-fab';
    fab.title = '打开自动发送队列';
    fab.innerHTML = `<span>📋</span><span class="ttaq-badge ttaq-hidden">0</span>`;
    fab.addEventListener('click', openPanel);
    document.body.appendChild(fab);

    ui.overlay = overlay;
    ui.toastEl = toast;
    ui.exportBannerEl = exportBanner;
    ui.fab = fab;
    ui.fabBadge = fab.querySelector('.ttaq-badge');
    ui.statusPill = overlay.querySelector('#ttaq_status_pill');
    ui.subtitle = overlay.querySelector('#ttaq_subtitle');
    ui.toggleRunBtn = overlay.querySelector('#ttaq_toggle_run_btn');
    ui.sendNowBtn = overlay.querySelector('#ttaq_send_now_btn');
    ui.exportShareTopBtn = overlay.querySelector('#ttaq_export_share_top_btn');
    ui.clearBtn = overlay.querySelector('#ttaq_clear_btn');
    ui.delayInput = overlay.querySelector('#ttaq_delay_input');

    ui.tabBtns = {
        queue: overlay.querySelector('#ttaq_tab_btn_queue'),
        presets: overlay.querySelector('#ttaq_tab_btn_presets'),
        settings: overlay.querySelector('#ttaq_tab_btn_settings'),
    };
    ui.tabPanes = {
        queue: overlay.querySelector('#ttaq_pane_queue'),
        presets: overlay.querySelector('#ttaq_pane_presets'),
        settings: overlay.querySelector('#ttaq_pane_settings'),
    };

    ui.quickChipsWrap = overlay.querySelector('#ttaq_quick_wrap');
    ui.quickChipsEl = overlay.querySelector('#ttaq_quick_chips');
    ui.composerInput = overlay.querySelector('#ttaq_composer_input');
    ui.addBtn = overlay.querySelector('#ttaq_add_btn');
    ui.batchAddBtn = overlay.querySelector('#ttaq_batch_add_btn');
    ui.saveAsPresetBtn = overlay.querySelector('#ttaq_save_as_preset_btn');
    ui.listCount = overlay.querySelector('#ttaq_list_count');
    ui.listEl = overlay.querySelector('#ttaq_list');

    ui.presetLabelInput = overlay.querySelector('#ttaq_preset_label_input');
    ui.presetTextInput = overlay.querySelector('#ttaq_preset_text_input');
    ui.presetAddBtn = overlay.querySelector('#ttaq_preset_add_btn');
    ui.presetListCount = overlay.querySelector('#ttaq_preset_list_count');
    ui.presetListEl = overlay.querySelector('#ttaq_preset_list');

    ui.pauseOnErrorInput = overlay.querySelector('#ttaq_pause_err_input');
    ui.checkEmptyInput = overlay.querySelector('#ttaq_check_empty_input');
    ui.checkSysFlagInput = overlay.querySelector('#ttaq_check_sys_input');
    ui.errorRulesInput = overlay.querySelector('#ttaq_error_rules_input');
    ui.resetRulesBtn = overlay.querySelector('#ttaq_reset_rules_btn');
    ui.notifyInput = overlay.querySelector('#ttaq_notify_input');
    ui.keepAwakeInput = overlay.querySelector('#ttaq_wakelock_input');
    ui.onCompleteExportSelect = overlay.querySelector('#ttaq_complete_export_select');

    // Close & backdrop events
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closePanel();
    });
    overlay.querySelector('#ttaq_close_btn').addEventListener('click', closePanel);

    // Tab switching
    for (const [tabKey, btn] of Object.entries(ui.tabBtns)) {
        btn.addEventListener('click', () => switchTab(tabKey));
    }
    overlay.querySelector('#ttaq_goto_presets_btn').addEventListener('click', () => switchTab('presets'));

    // Top controls
    ui.toggleRunBtn.addEventListener('click', () => {
        if (state.status === 'running' || state.status === 'cooldown') {
            setPaused('已手动暂停');
        } else {
            startQueue();
        }
    });

    ui.sendNowBtn.addEventListener('click', () => {
        if (state.queue.length === 0) return;
        if (isCurrentlyGenerating()) {
            showToast('AI 正在回复中，请等待当前回复完成');
            return;
        }
        clearCooldownTimers();
        if (state.status === 'cooldown') {
            state.status = 'running';
        }
        dispatchNextQueuedMessage();
    });

    ui.clearBtn.addEventListener('click', () => {
        if (state.queue.length === 0) return;
        if (window.confirm(`确定清空当前会话的 ${state.queue.length} 条待发送消息吗？`)) {
            clearQueue();
        }
    });

    // Export / Share bindings
    ui.exportShareTopBtn.addEventListener('click', () => exportAndShareCurrentChat());
    overlay.querySelector('#ttaq_manual_share_btn').addEventListener('click', () => exportAndShareCurrentChat());
    overlay.querySelector('#ttaq_manual_save_btn').addEventListener('click', () => exportAndSaveCurrentChat());

    // Completion banner uses pre-fetched cachedExport so navigator.share executes synchronously on tap gesture!
    exportBanner.querySelector('#ttaq_banner_share_btn').addEventListener('click', () => {
        if (state.cachedExport) {
            sharePreparedToReader(state.cachedExport);
        } else {
            exportAndShareCurrentChat();
        }
    });
    exportBanner.querySelector('#ttaq_banner_save_btn').addEventListener('click', () => {
        if (state.cachedExport) {
            downloadJsonlFile(state.cachedExport);
            hideExportBanner();
        } else {
            exportAndSaveCurrentChat();
        }
    });
    exportBanner.querySelector('#ttaq_banner_close_btn').addEventListener('click', hideExportBanner);

    // Track caret position in composer so tapping quick chips inserts seamlessly without forcing newline
    const syncComposerCaret = () => {
        if (typeof ui.composerInput?.selectionStart === 'number') {
            state.composerCaret = ui.composerInput.selectionStart;
        }
    };
    ['click', 'keyup', 'select', 'input', 'blur'].forEach((evt) => {
        ui.composerInput.addEventListener(evt, syncComposerCaret);
    });

    // Queue composer actions
    ui.addBtn.addEventListener('click', async () => {
        const val = ui.composerInput.value.trim();
        if (!val) return;
        await addQueueItems([val]);
        ui.composerInput.value = '';
        state.composerCaret = null;
        showToast(`已整段加入队列（共 ${state.queue.length} 条）`);
    });

    ui.batchAddBtn.addEventListener('click', async () => {
        const raw = ui.composerInput.value;
        const parts = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        if (parts.length === 0) return;
        const count = await addQueueItems(parts);
        ui.composerInput.value = '';
        state.composerCaret = null;
        showToast(`已按换行拆分为 ${count} 条消息加入队列`);
    });

    overlay.querySelector('#ttaq_clear_input_btn').addEventListener('click', () => {
        if (!ui.composerInput.value) return;
        ui.composerInput.value = '';
        state.composerCaret = null;
    });

    ui.saveAsPresetBtn.addEventListener('click', () => {
        const val = ui.composerInput.value.trim();
        if (!val) {
            showToast('请先在输入框输入要保存为常用消息的内容');
            return;
        }
        addPreset('', val);
        showToast('⭐ 已保存到常用消息，点击上方标签即可直接入队');
    });

    // Presets tab actions
    ui.presetAddBtn.addEventListener('click', () => {
        const label = ui.presetLabelInput.value.trim();
        const text = ui.presetTextInput.value.trim();
        if (!text) {
            showToast('请输入常用消息内容');
            return;
        }
        addPreset(label, text);
        ui.presetLabelInput.value = '';
        ui.presetTextInput.value = '';
        showToast('⭐ 已保存常用消息');
    });

    // Settings bindings
    syncSettingsInputsFromState();

    ui.delayInput.addEventListener('change', () => {
        state.settings.delaySeconds = clampDelay(ui.delayInput.value);
        ui.delayInput.value = String(state.settings.delaySeconds);
        saveSettings();
    });
    ui.pauseOnErrorInput.addEventListener('change', () => {
        state.settings.pauseOnError = ui.pauseOnErrorInput.checked;
        saveSettings();
    });
    ui.checkEmptyInput.addEventListener('change', () => {
        state.settings.checkEmptyReply = ui.checkEmptyInput.checked;
        saveSettings();
    });
    ui.checkSysFlagInput.addEventListener('change', () => {
        state.settings.checkSystemErrorFlag = ui.checkSysFlagInput.checked;
        saveSettings();
    });
    ui.errorRulesInput.addEventListener('input', () => {
        state.settings.errorRulesText = ui.errorRulesInput.value;
        saveSettings();
    });
    ui.resetRulesBtn.addEventListener('click', () => {
        if (!window.confirm('确定将正文报错匹配规则恢复为默认列表吗？')) return;
        state.settings.errorRulesText = DEFAULT_ERROR_RULES;
        ui.errorRulesInput.value = DEFAULT_ERROR_RULES;
        saveSettings();
        showToast('已恢复默认报错规则');
    });
    ui.notifyInput.addEventListener('change', () => {
        state.settings.notifyOnComplete = ui.notifyInput.checked;
        saveSettings();
    });
    ui.keepAwakeInput.addEventListener('change', () => {
        state.settings.keepAwake = ui.keepAwakeInput.checked;
        saveSettings();
        if (!state.settings.keepAwake) {
            releaseWakeLock();
        } else if (state.status === 'running' || state.status === 'cooldown') {
            requestWakeLock();
        }
    });
    ui.onCompleteExportSelect.addEventListener('change', () => {
        state.settings.onCompleteExportMode = ui.onCompleteExportSelect.value;
        saveSettings();
    });
}

function syncSettingsInputsFromState() {
    if (!ui.delayInput) return;
    ui.delayInput.value = String(state.settings.delaySeconds);
    ui.pauseOnErrorInput.checked = Boolean(state.settings.pauseOnError);
    ui.checkEmptyInput.checked = Boolean(state.settings.checkEmptyReply);
    ui.checkSysFlagInput.checked = Boolean(state.settings.checkSystemErrorFlag);
    ui.errorRulesInput.value = state.settings.errorRulesText ?? '';
    ui.notifyInput.checked = Boolean(state.settings.notifyOnComplete);
    ui.keepAwakeInput.checked = Boolean(state.settings.keepAwake);
    if (ui.onCompleteExportSelect) {
        ui.onCompleteExportSelect.value = state.settings.onCompleteExportMode || 'banner';
    }
}

function mountInputBarButtons() {
    if (document.getElementById('ttaq_open_btn')) return true;

    const rightForm = document.getElementById('rightSendForm');
    const sendBut = document.getElementById('send_but');
    const leftForm = document.getElementById('leftSendForm');
    const host = rightForm || leftForm;

    if (!host) {
        if (ui.fab) ui.fab.style.display = 'inline-flex';
        return false;
    }

    if (ui.fab) ui.fab.style.display = 'none';

    const enqueueBtn = document.createElement('button');
    enqueueBtn.type = 'button';
    enqueueBtn.id = 'ttaq_enqueue_btn';
    enqueueBtn.className = 'ttaq-bar-btn fa-solid fa-layer-group';
    enqueueBtn.title = '把输入框内容加入队列（输入为空时打开队列）';
    enqueueBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        enqueueFromMainTextarea();
    });

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.id = 'ttaq_open_btn';
    openBtn.className = 'ttaq-bar-btn fa-solid fa-list-ol';
    openBtn.title = '打开自动发送队列';
    const badge = document.createElement('span');
    badge.className = 'ttaq-badge ttaq-hidden';
    badge.textContent = '0';
    openBtn.appendChild(badge);
    openBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openPanel();
    });

    if (rightForm && sendBut && sendBut.parentElement === rightForm) {
        rightForm.insertBefore(openBtn, sendBut);
        rightForm.insertBefore(enqueueBtn, openBtn);
    } else {
        host.appendChild(enqueueBtn);
        host.appendChild(openBtn);
    }

    ui.enqueueBtn = enqueueBtn;
    ui.openBtn = openBtn;
    ui.badge = badge;
    return true;
}

function renderStatusOnly() {
    const count = state.queue.length;
    const presetCount = state.presets.length;

    for (const b of [ui.badge, ui.fabBadge]) {
        if (!b) continue;
        b.textContent = String(count);
        b.classList.toggle('ttaq-hidden', count === 0);
    }

    if (ui.tabBtns.queue) {
        ui.tabBtns.queue.textContent = `📋 队列 (${count})`;
    }
    if (ui.tabBtns.presets) {
        ui.tabBtns.presets.textContent = `⭐ 常用 (${presetCount})`;
    }

    if (ui.openBtn) {
        ui.openBtn.classList.toggle('ttaq-running', state.status === 'running' || state.status === 'cooldown');
        ui.openBtn.classList.toggle('ttaq-paused', state.status === 'paused' && !state.pausedByError);
        ui.openBtn.classList.toggle('ttaq-error', state.status === 'paused' && state.pausedByError);
    }

    if (!ui.statusPill || !ui.subtitle) return;

    ui.statusPill.classList.remove('is-running', 'is-cooldown', 'is-paused', 'is-error');

    if (state.status === 'running') {
        ui.statusPill.textContent = isCurrentlyGenerating() ? '等待回复' : '运行中';
        ui.statusPill.classList.add('is-running');
        ui.subtitle.textContent = isCurrentlyGenerating()
            ? `AI 正在回复，完成后将自动发送下一条（剩余 ${count} 条）`
            : `准备发送队列消息（剩余 ${count} 条）`;
    } else if (state.status === 'cooldown') {
        const remainSec = Math.max(0, (state.cooldownEndAt - Date.now()) / 1000).toFixed(1);
        ui.statusPill.textContent = `${remainSec}s 后发送`;
        ui.statusPill.classList.add('is-cooldown');
        ui.subtitle.textContent = `缓冲倒计时 ${remainSec} 秒，点击暂停可取消本次发送`;
    } else if (state.status === 'paused') {
        ui.statusPill.textContent = state.pausedByError ? '报错暂停' : '已暂停';
        ui.statusPill.classList.add(state.pausedByError ? 'is-error' : 'is-paused');
        ui.subtitle.textContent = state.pauseReason || `队列已暂停（剩余 ${count} 条）`;
    } else {
        ui.statusPill.textContent = '空闲';
        ui.subtitle.textContent = count > 0
            ? `已准备 ${count} 条消息，点击「开始队列」即可自动续发`
            : 'AI 回复完成后将自动发送下一条';
    }

    if (ui.toggleRunBtn) {
        const active = state.status === 'running' || state.status === 'cooldown';
        ui.toggleRunBtn.textContent = active ? '⏸ 暂停' : '▶ 开始队列';
        ui.toggleRunBtn.classList.toggle('ttaq-btn-primary', !active);
        ui.toggleRunBtn.classList.toggle('ttaq-btn-warn', active);
        ui.toggleRunBtn.disabled = !active && count === 0;
    }

    if (ui.sendNowBtn) {
        ui.sendNowBtn.disabled = count === 0 || isCurrentlyGenerating();
    }

    if (ui.clearBtn) {
        ui.clearBtn.disabled = count === 0;
    }
}

function renderQuickChips() {
    if (!ui.quickChipsEl) return;
    ui.quickChipsEl.innerHTML = '';

    if (state.presets.length === 0) {
        const hint = document.createElement('span');
        hint.className = 'ttaq-hint';
        hint.textContent = '暂无常用消息。可在下方输入后点「⭐ 存为常用」，或点右上角「管理常用 →」添加。';
        ui.quickChipsEl.appendChild(hint);
        return;
    }

    state.presets.forEach((preset) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ttaq-chip';
        chip.title = `点击追加到输入框（不换行）：\n${preset.text}`;

        // Prevent desktop mousedown from blurring textarea when user is actively typing
        chip.addEventListener('mousedown', (e) => e.preventDefault());

        const plus = document.createElement('span');
        plus.textContent = '+';
        plus.style.fontWeight = '700';

        const label = document.createElement('span');
        label.className = 'ttaq-chip-label';
        label.textContent = summarizeLabel(preset.label, preset.text, 20);

        chip.appendChild(plus);
        chip.appendChild(label);
        chip.addEventListener('click', () => insertPresetIntoComposer(preset));
        ui.quickChipsEl.appendChild(chip);
    });
}

function renderQueueList() {
    if (!ui.listEl || !ui.listCount) return;
    ui.listCount.textContent = `待发送消息 (${state.queue.length})`;
    ui.listEl.innerHTML = '';

    if (state.queue.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'ttaq-empty';
        empty.textContent = '当前没有排队消息。\n可点击上方常用消息一键入队，或在输入框编写多条内容。';
        ui.listEl.appendChild(empty);
        return;
    }

    state.queue.forEach((item, idx) => {
        const card = document.createElement('div');
        card.className = `ttaq-item${idx === 0 ? ' is-first-queue' : ''}`;

        if (state.editingId === item.id) {
            const ta = document.createElement('textarea');
            ta.className = 'ttaq-textarea';
            ta.value = item.text;

            const actions = document.createElement('div');
            actions.className = 'ttaq-item-actions';

            const saveBtn = document.createElement('button');
            saveBtn.type = 'button';
            saveBtn.className = 'ttaq-btn ttaq-btn-accent ttaq-btn-sm';
            saveBtn.textContent = '保存';
            saveBtn.addEventListener('click', async () => {
                const updated = ta.value.trim();
                if (!updated) {
                    showToast('内容不能为空');
                    return;
                }
                item.text = updated;
                state.editingId = null;
                await saveQueueForCurrentChat();
                renderUI();
            });

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'ttaq-btn ttaq-btn-sm';
            cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', () => {
                state.editingId = null;
                renderUI();
            });

            actions.appendChild(cancelBtn);
            actions.appendChild(saveBtn);
            card.appendChild(ta);
            card.appendChild(actions);
        } else {
            const top = document.createElement('div');
            top.className = 'ttaq-item-top';

            const indexBadge = document.createElement('span');
            indexBadge.className = 'ttaq-item-index';
            indexBadge.textContent = String(idx + 1);

            const contentWrap = document.createElement('div');
            contentWrap.className = 'ttaq-item-content';

            const textEl = document.createElement('div');
            textEl.className = 'ttaq-item-text';
            textEl.textContent = item.text;

            contentWrap.appendChild(textEl);
            top.appendChild(indexBadge);
            top.appendChild(contentWrap);

            const actions = document.createElement('div');
            actions.className = 'ttaq-item-actions';

            const makeBtn = (label, title, onClick, extraClass = '', disabled = false) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `ttaq-btn ttaq-btn-sm ${extraClass}`.trim();
                btn.textContent = label;
                btn.title = title;
                btn.disabled = disabled;
                btn.addEventListener('click', onClick);
                return btn;
            };

            actions.appendChild(
                makeBtn('⭐', '保存为常用消息', () => {
                    addPreset('', item.text);
                    showToast('⭐ 已保存到常用消息');
                }),
            );
            if (idx > 0) {
                actions.appendChild(makeBtn('置顶', '移到最前', () => moveItemToTop(idx)));
            }
            actions.appendChild(makeBtn('↑', '上移', () => moveItem(idx, -1), '', idx === 0));
            actions.appendChild(makeBtn('↓', '下移', () => moveItem(idx, 1), '', idx === state.queue.length - 1));
            actions.appendChild(
                makeBtn('编辑', '编辑消息', () => {
                    state.editingId = item.id;
                    renderUI();
                }),
            );
            actions.appendChild(makeBtn('删除', '删除消息', () => deleteItem(idx), 'ttaq-btn-danger'));

            card.appendChild(top);
            card.appendChild(actions);
        }

        ui.listEl.appendChild(card);
    });
}

function renderPresetsList() {
    if (!ui.presetListEl || !ui.presetListCount) return;
    ui.presetListCount.textContent = `已保存常用消息 (${state.presets.length})`;
    ui.presetListEl.innerHTML = '';

    if (state.presets.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'ttaq-empty';
        empty.textContent = '还没有保存常用消息。\n在上方输入常用的推进指令或对话，保存后即可随时一键填入发送队列！';
        ui.presetListEl.appendChild(empty);
        return;
    }

    state.presets.forEach((preset, idx) => {
        const card = document.createElement('div');
        card.className = 'ttaq-item';

        if (state.editingPresetId === preset.id) {
            const labelIn = document.createElement('input');
            labelIn.type = 'text';
            labelIn.className = 'ttaq-input';
            labelIn.placeholder = '按钮简称（可选）';
            labelIn.value = preset.label || '';

            const textIn = document.createElement('textarea');
            textIn.className = 'ttaq-textarea';
            textIn.value = preset.text;

            const actions = document.createElement('div');
            actions.className = 'ttaq-item-actions';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'ttaq-btn ttaq-btn-sm';
            cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', () => {
                state.editingPresetId = null;
                renderUI();
            });

            const saveBtn = document.createElement('button');
            saveBtn.type = 'button';
            saveBtn.className = 'ttaq-btn ttaq-btn-accent ttaq-btn-sm';
            saveBtn.textContent = '保存';
            saveBtn.addEventListener('click', () => {
                const newText = textIn.value.trim();
                if (!newText) {
                    showToast('常用消息内容不能为空');
                    return;
                }
                preset.label = labelIn.value.trim();
                preset.text = newText;
                state.editingPresetId = null;
                savePresets();
                renderUI();
            });

            actions.appendChild(cancelBtn);
            actions.appendChild(saveBtn);
            card.appendChild(labelIn);
            card.appendChild(textIn);
            card.appendChild(actions);
        } else {
            const top = document.createElement('div');
            top.className = 'ttaq-item-top';

            const indexBadge = document.createElement('span');
            indexBadge.className = 'ttaq-item-index';
            indexBadge.textContent = '⭐';

            const contentWrap = document.createElement('div');
            contentWrap.className = 'ttaq-item-content';

            if (preset.label) {
                const titleEl = document.createElement('div');
                titleEl.className = 'ttaq-item-title';
                titleEl.textContent = preset.label;
                contentWrap.appendChild(titleEl);
            }

            const textEl = document.createElement('div');
            textEl.className = 'ttaq-item-text';
            textEl.textContent = preset.text;
            contentWrap.appendChild(textEl);

            top.appendChild(indexBadge);
            top.appendChild(contentWrap);

            const actions = document.createElement('div');
            actions.className = 'ttaq-item-actions';

            const makeBtn = (label, title, onClick, extraClass = '', disabled = false) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `ttaq-btn ttaq-btn-sm ${extraClass}`.trim();
                btn.textContent = label;
                btn.title = title;
                btn.disabled = disabled;
                btn.addEventListener('click', onClick);
                return btn;
            };

            actions.appendChild(
                makeBtn('填入输入框', '追加到队列输入框（不换行），再由你选择整段或分条入队', () => {
                    insertPresetIntoComposer(preset);
                }, 'ttaq-btn-accent'),
            );
            actions.appendChild(makeBtn('↑', '上移', () => movePreset(idx, -1), '', idx === 0));
            actions.appendChild(
                makeBtn('↓', '下移', () => movePreset(idx, 1), '', idx === state.presets.length - 1),
            );
            actions.appendChild(
                makeBtn('编辑', '编辑该常用消息', () => {
                    state.editingPresetId = preset.id;
                    renderUI();
                }),
            );
            actions.appendChild(makeBtn('删除', '删除该常用消息', () => deletePreset(idx), 'ttaq-btn-danger'));

            card.appendChild(top);
            card.appendChild(actions);
        }

        ui.presetListEl.appendChild(card);
    });
}

function renderUI() {
    renderStatusOnly();
    if (!state.panelOpen) return;

    if (state.activeTab === 'queue') {
        renderQuickChips();
        renderQueueList();
    } else if (state.activeTab === 'presets') {
        renderPresetsList();
    }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function init() {
    if (window.__TT_AUTO_QUEUE_INITIALIZED__) return;
    window.__TT_AUTO_QUEUE_INITIALIZED__ = true;

    try {
        await (window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__);
    } catch {
        // Running in standard SillyTavern or host ready unavailable
    }

    loadSettings();
    loadPresets();
    buildPanelDOM();

    let attempts = 0;
    const tryMount = () => {
        if (mountInputBarButtons() || attempts >= 15) {
            renderUI();
            return;
        }
        attempts += 1;
        setTimeout(tryMount, 400);
    };
    tryMount();

    await loadQueueForCurrentChat();

    let bindAttempts = 0;
    const tryBindEvents = () => {
        if (bindSillyTavernEvents() || bindAttempts >= 20) return;
        bindAttempts += 1;
        setTimeout(tryBindEvents, 500);
    };
    tryBindEvents();

    renderUI();
    console.info(`[${EXT_NAMESPACE}] Auto-Send Queue v${EXT_VERSION} loaded.`);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
    init();
}
