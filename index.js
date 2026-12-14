/**
 * Auto-Send Queue (自动发送队列) for TauriTavern (Android / Desktop) & SillyTavern
 *
 * Features:
 * - Pre-compose multiple messages (single or batch-split by blank lines)
 * - Auto-sends the next queued message after AI finishes replying
 * - Safety circuit-breakers: auto-pause on manual stop, empty/failed AI reply, or chat switch
 * - Per-chat persistence via TauriTavern `api.chat.current.handle().store` (fallback: localStorage)
 * - Mobile-first UI compatible with TauriTavern Layout ABI v2
 */

const EXT_NAMESPACE = 'tt-auto-send-queue';
const EXT_VERSION = '1.0.4';
const SETTINGS_STORAGE_KEY = `${EXT_NAMESPACE}:settings:v1`;
const FALLBACK_QUEUE_PREFIX = `${EXT_NAMESPACE}:queue:`;

const DEFAULT_SETTINGS = {
    delaySeconds: 2.5,
    pauseOnError: true,
    notifyOnComplete: true,
    keepAwake: true,
    customErrorKeywords: '',
};

const BUILTIN_ERROR_PATTERNS = [
    /^\s*\[API\s*错误\]/im,
    /^\s*\[API\s*Error\]/im,
    /^\s*\[(错误|Error|网络错误|请求失败)\]/im,
    /响应读取中断/,
    /网络连接可能不稳定/,
    /目标服务提前断开了连接/,
    /请检查网络连接[、,，]?VPN/,
    /^(API\s*Error|Request\s*failed|Network\s*Error)\s*[:：]/im,
    /HTTP\s*(401|402|403|429|500|502|503|504)\b/i,
    /\b(ECONNRESET|ETIMEDOUT|ECONNREFUSED|Failed to fetch|NetworkError)\b/i,
];

const state = {
    /** @type {'idle' | 'running' | 'cooldown' | 'paused'} */
    status: 'idle',
    pauseReason: '',
    pausedByError: false,
    /** @type {Array<{ id: string, text: string, createdAt: number }>} */
    queue: [],
    editingId: null,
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
    clearBtn: null,
    composerInput: null,
    addBtn: null,
    batchAddBtn: null,
    listCount: null,
    listEl: null,
    delayInput: null,
    pauseOnErrorInput: null,
    notifyInput: null,
    keepAwakeInput: null,
    customKeywordsInput: null,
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

function isStopButtonVisible() {
    const stopBtn = document.getElementById('mes_stop');
    if (!stopBtn || stopBtn.classList.contains('displayNone')) return false;
    const style = window.getComputedStyle(stopBtn);
    return style.display !== 'none' && style.visibility !== 'hidden';
}

function isCurrentlyGenerating() {
    // 1. Official TauriTavern / SillyTavern body flag (set in deactivateSendButtons, deleted in activateSendButtons)
    if (document.body?.dataset?.generating === 'true') {
        return true;
    }

    // 2. #mes_stop is explicitly switched to display:flex while generating and display:none when idle
    const stopBtn = document.getElementById('mes_stop');
    if (stopBtn) {
        if (isStopButtonVisible()) {
            return true;
        }
        // #mes_stop exists and is hidden, and body.dataset.generating is not 'true' => definitely idle.
        // Note: do NOT check #send_but visibility here because #send_but has .displayNone whenever #send_textarea is empty!
        state.isGenerating = false;
        return false;
    }

    // 3. Fallback when send form is not mounted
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
// Settings & Per-Chat Queue Persistence
// ---------------------------------------------------------------------------

function loadSettings() {
    try {
        const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            state.settings = {
                ...DEFAULT_SETTINGS,
                ...parsed,
                delaySeconds: clampDelay(parsed.delaySeconds),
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

async function loadQueueForCurrentChat() {
    const chatKey = getCurrentChatKey();
    state.currentChatKey = chatKey;
    let items = null;

    // Prefer TauriTavern native per-chat KV store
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
            // May fail if no chat is currently open; fallback to localStorage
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

    // Always write localStorage mirror as fast backup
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
// WakeLock & Completion Notification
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
        // WebView or OS may deny wakeLock; safe to ignore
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

function triggerCompletionNotice() {
    showToast('队列消息已全部发送并回复完成');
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
        // Transitioned from generating -> idle, but GENERATION_ENDED event didn't trigger yet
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

    // Deduplicate multiple finish signals (GENERATION_ENDED + MutationObserver + heartbeat)
    if (state.turnFinishPending) return;
    state.turnFinishPending = true;
    state.sawGeneratingThisTurn = false;

    // Brief 350ms settle so ctx.chat finishes appending the assistant message before validation
    setTimeout(() => {
        state.turnFinishPending = false;
        if (state.status !== 'running') return;
        if (isCurrentlyGenerating()) {
            // A new generation already started
            state.sawGeneratingThisTurn = true;
            return;
        }

        // Safety check before sending the next item (also check even if queue is now empty so user gets error alert)
        if (state.settings.pauseOnError) {
            const check = verifyLastAssistantReply();
            if (!check.ok) {
                setPaused(check.reason, { isError: true });
                return;
            }
        }

        // All queued items have been sent and the final AI reply just finished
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
        // Still busy; stay in running state and wait for GENERATION_ENDED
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

    // Preserve whatever the user may be drafting in the main textarea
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
        // Restore item on unexpected failure
        state.queue.unshift(nextItem);
        state.sentInRunCount = Math.max(0, state.sentInRunCount - 1);
        await saveQueueForCurrentChat();
        setPaused(`触发发送失败: ${err?.message || err}`);
        return;
    }

    // Watchdog: if sending failed to trigger (e.g. API disconnected or no active chat), restore and pause
    if (state.dispatchWatchdogId !== null) {
        clearTimeout(state.dispatchWatchdogId);
    }
    state.dispatchWatchdogId = setTimeout(async () => {
        state.dispatchWatchdogId = null;
        if (state.status !== 'running') return;
        if (state.dispatchSawActivity || isCurrentlyGenerating()) return;

        // Nothing started after 2s — restore the item so it's never lost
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

    // Restore user's unsent draft if SillyTavern cleared the input after sending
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

function detectErrorInReplyText(text) {
    for (const pattern of BUILTIN_ERROR_PATTERNS) {
        if (pattern.test(text)) {
            const firstLine = text.split(/\r?\n/).find((l) => l.trim())?.trim() || 'API 报错';
            return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
        }
    }

    const customRaw = state.settings.customErrorKeywords || '';
    if (customRaw.trim()) {
        const keywords = customRaw
            .split(/[,，\r\n]+/)
            .map((k) => k.trim())
            .filter(Boolean);
        for (const kw of keywords) {
            if (text.includes(kw)) {
                return `回复包含报错关键词「${kw}」`;
            }
        }
    }

    return null;
}

function verifyLastAssistantReply() {
    const ctx = getSTContext();
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || chat.length === 0) {
        return { ok: false, reason: '当前聊天记录为空' };
    }
    const last = chat[chat.length - 1];
    if (!last) {
        return { ok: false, reason: '未检测到最新消息' };
    }
    if (last.is_user) {
        return { ok: false, reason: 'AI 未返回回复（可能是接口报错或超时）' };
    }
    if (last.is_system) {
        return { ok: false, reason: '最新消息为系统提示/报错，已自动暂停' };
    }
    if (last.extra?.error || last.extra?.api_error) {
        return { ok: false, reason: '检测到接口错误标记，已自动暂停' };
    }
    const text = typeof last.mes === 'string' ? last.mes.trim() : '';
    if (!text) {
        return { ok: false, reason: 'AI 返回了空内容' };
    }

    const errorHit = detectErrorInReplyText(text);
    if (errorHit) {
        return { ok: false, reason: errorHit };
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

        await loadQueueForCurrentChat();
        state.status = state.queue.length > 0 && wasActive ? 'paused' : 'idle';
        state.pauseReason = state.status === 'paused' ? '已切换对话，队列自动暂停' : '';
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
// Queue Manipulation Actions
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

// ---------------------------------------------------------------------------
// UI Construction & Rendering
// ---------------------------------------------------------------------------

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
                <button type="button" class="ttaq-btn" id="ttaq_send_now_btn" title="立即发送队首消息">⏭ 立即发下一条</button>
                <button type="button" class="ttaq-btn ttaq-btn-danger" id="ttaq_clear_btn">🗑 清空</button>
                <label class="ttaq-inline-delay" title="AI 回复完成后等待多少秒发送下一条">
                    <span>间隔</span>
                    <input type="number" id="ttaq_delay_input" min="0.5" max="60" step="0.5" />
                    <span>秒</span>
                </label>
            </div>

            <div class="ttaq-body">
                <div class="ttaq-composer">
                    <textarea
                        class="ttaq-textarea"
                        id="ttaq_composer_input"
                        placeholder="输入提前准备好的消息…&#10;提示：每写一行按回车，点「按换行批量添加」即可每行拆成一条！"
                    ></textarea>
                    <div class="ttaq-composer-actions">
                        <div class="ttaq-composer-btns">
                            <button type="button" class="ttaq-btn ttaq-btn-accent ttaq-btn-sm" id="ttaq_add_btn">+ 整段加入(1条)</button>
                            <button type="button" class="ttaq-btn ttaq-btn-sm" id="ttaq_batch_add_btn">📑 按换行批量添加</button>
                        </div>
                        <span class="ttaq-hint">按会话独立保存</span>
                    </div>
                </div>

                <div class="ttaq-list-header">
                    <span id="ttaq_list_count">待发送消息 (0)</span>
                    <span class="ttaq-hint">第 1 条将最先发送</span>
                </div>
                <div class="ttaq-list" id="ttaq_list"></div>

                <details class="ttaq-settings" open>
                    <summary>⚙ 更多设置</summary>
                    <div class="ttaq-settings-body">
                        <label class="ttaq-setting-row">
                            <span>AI 报错或空回复时自动暂停</span>
                            <input type="checkbox" id="ttaq_pause_err_input" />
                        </label>
                        <label class="ttaq-setting-row">
                            <span>全部发完 / 报错暂停时震动与提示音</span>
                            <input type="checkbox" id="ttaq_notify_input" />
                        </label>
                        <label class="ttaq-setting-row">
                            <span>运行中尝试保持屏幕常亮 (WakeLock)</span>
                            <input type="checkbox" id="ttaq_wakelock_input" />
                        </label>
                        <label class="ttaq-setting-col">
                            <span>自定义报错暂停词（逗号分隔，内置已含 [API 错误] 等）</span>
                            <input type="text" id="ttaq_custom_keywords_input" placeholder="例如：余额不足, 请求过多, overloaded" />
                        </label>
                    </div>
                </details>
            </div>
        </div>
    `;

    document.body.appendChild(overlay);

    // Toast
    const toast = document.createElement('div');
    toast.className = 'ttaq-toast';
    toast.id = 'ttaq_toast';
    document.body.appendChild(toast);

    // Floating fallback button
    const fab = document.createElement('button');
    fab.type = 'button';
    fab.className = 'ttaq-fab';
    fab.title = '打开自动发送队列';
    fab.innerHTML = `<span>📋</span><span class="ttaq-badge ttaq-hidden">0</span>`;
    fab.addEventListener('click', openPanel);
    document.body.appendChild(fab);

    ui.overlay = overlay;
    ui.toastEl = toast;
    ui.fab = fab;
    ui.fabBadge = fab.querySelector('.ttaq-badge');
    ui.statusPill = overlay.querySelector('#ttaq_status_pill');
    ui.subtitle = overlay.querySelector('#ttaq_subtitle');
    ui.toggleRunBtn = overlay.querySelector('#ttaq_toggle_run_btn');
    ui.sendNowBtn = overlay.querySelector('#ttaq_send_now_btn');
    ui.clearBtn = overlay.querySelector('#ttaq_clear_btn');
    ui.composerInput = overlay.querySelector('#ttaq_composer_input');
    ui.addBtn = overlay.querySelector('#ttaq_add_btn');
    ui.batchAddBtn = overlay.querySelector('#ttaq_batch_add_btn');
    ui.listCount = overlay.querySelector('#ttaq_list_count');
    ui.listEl = overlay.querySelector('#ttaq_list');
    ui.delayInput = overlay.querySelector('#ttaq_delay_input');
    ui.pauseOnErrorInput = overlay.querySelector('#ttaq_pause_err_input');
    ui.notifyInput = overlay.querySelector('#ttaq_notify_input');
    ui.keepAwakeInput = overlay.querySelector('#ttaq_wakelock_input');
    ui.customKeywordsInput = overlay.querySelector('#ttaq_custom_keywords_input');

    // Panel events
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closePanel();
    });
    overlay.querySelector('#ttaq_close_btn').addEventListener('click', closePanel);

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

    ui.addBtn.addEventListener('click', async () => {
        const val = ui.composerInput.value.trim();
        if (!val) return;
        await addQueueItems([val]);
        ui.composerInput.value = '';
        showToast(`已加入队列（共 ${state.queue.length} 条）`);
    });

    ui.batchAddBtn.addEventListener('click', async () => {
        const raw = ui.composerInput.value;
        const parts = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        if (parts.length === 0) return;
        const count = await addQueueItems(parts);
        ui.composerInput.value = '';
        showToast(`已按换行拆分为 ${count} 条消息加入队列`);
    });

    // Settings bindings
    ui.delayInput.value = String(state.settings.delaySeconds);
    ui.pauseOnErrorInput.checked = state.settings.pauseOnError;
    ui.notifyInput.checked = state.settings.notifyOnComplete;
    ui.keepAwakeInput.checked = state.settings.keepAwake;
    ui.customKeywordsInput.value = state.settings.customErrorKeywords || '';

    ui.delayInput.addEventListener('change', () => {
        state.settings.delaySeconds = clampDelay(ui.delayInput.value);
        ui.delayInput.value = String(state.settings.delaySeconds);
        saveSettings();
    });
    ui.pauseOnErrorInput.addEventListener('change', () => {
        state.settings.pauseOnError = ui.pauseOnErrorInput.checked;
        saveSettings();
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
    ui.customKeywordsInput.addEventListener('change', () => {
        state.settings.customErrorKeywords = ui.customKeywordsInput.value.trim();
        saveSettings();
    });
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

    // Update badges
    for (const b of [ui.badge, ui.fabBadge]) {
        if (!b) continue;
        b.textContent = String(count);
        b.classList.toggle('ttaq-hidden', count === 0);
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
        ui.toggleRunBtn.textContent = active ? '⏸ 暂停队列' : '▶ 开始队列';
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

function renderList() {
    if (!ui.listEl || !ui.listCount) return;
    ui.listCount.textContent = `待发送消息 (${state.queue.length})`;
    ui.listEl.innerHTML = '';

    if (state.queue.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'ttaq-empty';
        empty.textContent = '当前没有排队消息。\n你可以在上方输入多条内容，或直接点聊天输入框旁的入队按钮。';
        ui.listEl.appendChild(empty);
        return;
    }

    state.queue.forEach((item, idx) => {
        const card = document.createElement('div');
        card.className = 'ttaq-item';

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

            const textEl = document.createElement('div');
            textEl.className = 'ttaq-item-text';
            textEl.textContent = item.text;

            top.appendChild(indexBadge);
            top.appendChild(textEl);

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

            if (idx > 0) {
                actions.appendChild(makeBtn('置顶', '移到最前', () => moveItemToTop(idx)));
            }
            actions.appendChild(makeBtn('↑', '上移', () => moveItem(idx, -1), '', idx === 0));
            actions.appendChild(makeBtn('↓', '下移', () => moveItem(idx, 1), '', idx === state.queue.length - 1));
            actions.appendChild(makeBtn('编辑', '编辑消息', () => {
                state.editingId = item.id;
                renderUI();
            }));
            actions.appendChild(makeBtn('删除', '删除消息', () => deleteItem(idx), 'ttaq-btn-danger'));

            card.appendChild(top);
            card.appendChild(actions);
        }

        ui.listEl.appendChild(card);
    });
}

function renderUI() {
    renderStatusOnly();
    if (state.panelOpen) {
        renderList();
    }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function init() {
    if (window.__TT_AUTO_QUEUE_INITIALIZED__) return;
    window.__TT_AUTO_QUEUE_INITIALIZED__ = true;

    // Wait for TauriTavern host if present
    try {
        await (window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__);
    } catch {
        // Running in standard SillyTavern or host ready unavailable
    }

    loadSettings();
    buildPanelDOM();

    // Retry mounting input bar buttons in case send form renders slightly later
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

    // Retry binding SillyTavern events in case getContext() initializes slightly later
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
