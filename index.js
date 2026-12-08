import { extension_settings } from '../../../extensions.js';
import { getRequestHeaders, saveSettingsDebounced } from '../../../../script.js';
import { renderQrSvg } from './qr.js';

const EXTENSION_NAME = 'Bilibili-Companion';
const API_BASE = '/api/plugins/bilibili-proxy';

const defaultSettings = {
    showFab: true,
    sessdata: '',
    autoNext: true,
    audioOnly: false,
    showDanmaku: true,
    bgKeepAlive: true,
    defaultSize: 'half',
};

const state = {
    mode: 'rcmd',
    keyword: '',
    page: 1,
    items: [],
    loading: false,
    pluginAvailable: null,
    viewSize: 'half', // 'half' | 'full' | 'mini'
    miniOrb: false,
    commentsExpanded: false,
    halfTopPx: 52,
    halfLeftPx: null,
    shouldBePlaying: false,
    keepAliveCtx: null,
    currentVideo: null,
    hlsInstance: null,
    liveDanmuSource: null,
    danmaku: {
        list: [],
        cursor: 0,
        laneNextFree: new Array(7).fill(0),
    },
    playerTab: 'comments',
    user: { isLogin: false, uname: '', face: '' },
    qrTimer: null,
    comments: {
        oid: 0,
        page: 1,
        sort: 2,
        total: 0,
        list: [],
        loading: false,
    },
};

function getSettings() {
    if (!extension_settings[EXTENSION_NAME]) {
        extension_settings[EXTENSION_NAME] = { ...defaultSettings };
    }
    const s = extension_settings[EXTENSION_NAME];
    if (typeof s.autoNext !== 'boolean') s.autoNext = true;
    if (typeof s.audioOnly !== 'boolean') s.audioOnly = false;
    if (typeof s.showDanmaku !== 'boolean') s.showDanmaku = true;
    if (typeof s.bgKeepAlive !== 'boolean') s.bgKeepAlive = true;
    if (!s.defaultSize) s.defaultSize = 'half';
    return s;
}

function isDesktop() {
    return window.innerWidth >= 768;
}

function formatCount(num) {
    const n = Number(num) || 0;
    if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
    return String(n);
}

function formatTime(unixSec) {
    if (!unixSec) return '';
    const d = new Date(unixSec * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function proxyImg(url) {
    if (!url) return '';
    return `${API_BASE}/img?url=${encodeURIComponent(url)}`;
}

async function fetchJsonSafe(url, options = {}) {
    const resp = await fetch(url, options);
    const text = await resp.text();
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        if (resp.status === 404) {
            throw new Error('接口 404：请重启酒馆服务端以加载最新插件接口');
        }
        throw new Error(`服务端返回异常响应 (HTTP ${resp.status})`);
    }
    if (!resp.ok || data?.ok === false) {
        throw new Error(data?.error || `HTTP ${resp.status}`);
    }
    return data;
}

async function syncSessdataToServer() {
    const { sessdata } = getSettings();
    try {
        await fetch(`${API_BASE}/config`, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ sessdata: sessdata || '' }),
        });
    } catch {
        // ignore
    }
}

async function refreshLoginStatus() {
    try {
        const resp = await fetch(`${API_BASE}/login/status`);
        const data = await resp.json();
        if (data?.ok) {
            state.user = {
                isLogin: Boolean(data.isLogin),
                uname: data.uname || '',
                face: data.face || '',
            };
            updateLoginButtonUI();
        }
    } catch {
        // ignore
    }
}

function updateLoginButtonUI() {
    const btn = document.getElementById('bili-login-btn');
    if (!btn) return;
    if (state.user.isLogin && state.user.face) {
        btn.innerHTML = `<img src="${proxyImg(state.user.face)}" alt="" />`;
        btn.title = state.user.uname;
    } else if (state.user.isLogin) {
        btn.innerHTML = '<i class="fa-solid fa-user-check" style="color:#fb7299;"></i>';
        btn.title = state.user.uname;
    } else {
        btn.innerHTML = '<i class="fa-regular fa-user"></i>';
        btn.title = '登录';
    }
}

async function checkPluginHealth() {
    try {
        const resp = await fetch(`${API_BASE}/health`);
        if (!resp.ok) return false;
        const data = await resp.json();
        return Boolean(data?.ok);
    } catch {
        return false;
    }
}

function buildUI() {
    if (document.getElementById('bili-overlay')) return;

    const fab = document.createElement('button');
    fab.id = 'bili-fab';
    fab.innerHTML = '<span style="font-size:15px;font-weight:800;letter-spacing:-0.5px;">B站</span>';
    fab.addEventListener('click', () => openDrawer(getSettings().defaultSize));
    document.body.appendChild(fab);

    const miniBar = document.createElement('div');
    miniBar.id = 'bili-mini-bar';
    miniBar.innerHTML = `
        <div id="bili-mini-drag" class="bili-mini-drag">
            <img id="bili-mini-cover" class="bili-mini-cover" alt="" />
            <div class="bili-mini-info">
                <div id="bili-mini-title" class="bili-mini-title">Bilibili 后台播放中</div>
                <div id="bili-mini-sub" class="bili-mini-sub"></div>
            </div>
        </div>
        <div class="bili-mini-controls">
            <button id="bili-mini-play" class="bili-icon-btn"><i class="fa-solid fa-pause"></i></button>
            <button id="bili-mini-next" class="bili-icon-btn"><i class="fa-solid fa-forward-step"></i></button>
            <button id="bili-mini-orb" class="bili-icon-btn" title="缩成圆形"><i class="fa-regular fa-circle"></i></button>
            <button id="bili-mini-expand" class="bili-icon-btn"><i class="fa-solid fa-up-right-and-down-left-from-center"></i></button>
            <button id="bili-mini-close" class="bili-icon-btn"><i class="fa-solid fa-xmark"></i></button>
        </div>
    `;
    document.body.appendChild(miniBar);

    const overlay = document.createElement('div');
    overlay.id = 'bili-overlay';
    overlay.innerHTML = `
        <div id="bili-feed-view" style="display:flex;flex-direction:column;flex:1;min-height:0;">
            <div id="bili-feed-header" class="bili-header">
                <span class="bili-brand">B站</span>
                <div class="bili-search-wrap">
                    <input id="bili-search-input" type="search" placeholder="搜索视频 / BV号..." enterkeyhint="search" />
                    <button id="bili-search-btn" class="bili-icon-btn" style="width:24px;height:24px;">
                        <i class="fa-solid fa-magnifying-glass"></i>
                    </button>
                </div>
                <button id="bili-login-btn" class="bili-icon-btn">
                    <i class="fa-regular fa-user"></i>
                </button>
                <button id="bili-size-btn" class="bili-icon-btn">
                    <i class="fa-solid fa-expand"></i>
                </button>
                <button id="bili-minimize-btn" class="bili-icon-btn">
                    <i class="fa-solid fa-minus"></i>
                </button>
                <button id="bili-refresh-btn" class="bili-icon-btn">
                    <i class="fa-solid fa-rotate-right"></i>
                </button>
                <button id="bili-close-btn" class="bili-icon-btn">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
            <div class="bili-tabs">
                <button class="bili-tab active" data-mode="rcmd">首页推荐</button>
                <button class="bili-tab" data-mode="popular">热门</button>
                <button class="bili-tab" data-mode="ranking">全站排行</button>
                <button class="bili-tab" data-mode="bangumi">番剧</button>
                <button class="bili-tab" data-mode="live">直播</button>
            </div>
            <div id="bili-body" class="bili-body">
                <div id="bili-feed-content"></div>
            </div>
        </div>

        <div id="bili-player-view" class="bili-player-view">
            <div id="bili-player-topbar" class="bili-player-topbar">
                <button id="bili-back-btn" class="bili-icon-btn">
                    <i class="fa-solid fa-arrow-left"></i>
                </button>
                <span style="font-weight:600;font-size:13px;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" id="bili-player-header-title">视频播放</span>
                <button id="bili-player-size-btn" class="bili-icon-btn">
                    <i class="fa-solid fa-expand"></i>
                </button>
                <button id="bili-player-minimize-btn" class="bili-icon-btn">
                    <i class="fa-solid fa-minus"></i>
                </button>
                <a id="bili-ext-link" class="bili-icon-btn" target="_blank" rel="noopener noreferrer">
                    <i class="fa-solid fa-arrow-up-right-from-square"></i>
                </a>
                <button id="bili-player-close-btn" class="bili-icon-btn">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>

            <div id="bili-video-box" class="bili-video-box">
                <video id="bili-video-el" controls playsinline webkit-playsinline preload="auto"></video>
                <div id="bili-audio-card">
                    <img id="bili-audio-cover" class="bili-audio-cover" alt="" />
                    <div class="bili-audio-main">
                        <div id="bili-audio-title" class="bili-audio-title">仅音频播放中</div>
                        <div class="bili-audio-progress-row">
                            <input id="bili-audio-seek" type="range" min="0" max="100" value="0" step="0.1" />
                            <span id="bili-audio-time">0:00 / 0:00</span>
                        </div>
                    </div>
                    <button id="bili-audio-play-btn" class="bili-icon-btn"><i class="fa-solid fa-pause"></i></button>
                </div>
                <div id="bili-danmaku-layer"></div>
            </div>

            <div class="bili-controls-strip">
                <button id="bili-danmaku-btn" class="bili-pill-btn">
                    <i class="fa-solid fa-comment-dots"></i><span>弹幕</span>
                </button>
                <button id="bili-audio-mode-btn" class="bili-pill-btn">
                    <i class="fa-solid fa-headphones"></i><span>仅音频</span>
                </button>
                <button id="bili-pip-btn" class="bili-pill-btn" title="系统画中画小窗（切出酒馆可继续看）">
                    <i class="fa-regular fa-clone"></i><span>画中画</span>
                </button>
                <button id="bili-keepalive-btn" class="bili-pill-btn" title="切出酒馆后尽量保持后台播放">
                    <i class="fa-solid fa-shield-halved"></i><span>保活</span>
                </button>
                <button id="bili-autonext-btn" class="bili-pill-btn">
                    <i class="fa-solid fa-repeat"></i><span>连播</span>
                </button>
                <button id="bili-next-btn" class="bili-pill-btn">
                    <i class="fa-solid fa-forward-step"></i><span>下一个</span>
                </button>
                <button id="bili-bg-play-btn" class="bili-pill-btn">
                    <i class="fa-solid fa-comment-dots"></i><span>边聊边听</span>
                </button>
            </div>

            <div class="bili-subtabs">
                <div class="bili-subtabs-left">
                    <button class="bili-subtab active" data-subtab="comments" id="bili-comments-tab-btn">评论</button>
                    <button class="bili-subtab" data-subtab="info">简介 / 选集</button>
                </div>
                <button id="bili-expand-comments-btn" class="bili-pill-btn" style="height:22px;font-size:11px;margin-bottom:4px;">
                    <i class="fa-solid fa-angles-up"></i><span>展开评论</span>
                </button>
            </div>

            <div id="bili-player-body" class="bili-player-body">
                <div id="bili-comments-panel" class="bili-video-details"></div>
                <div id="bili-video-details" class="bili-video-details" style="display:none;"></div>
            </div>
        </div>

        <div id="bili-resize-handle" class="bili-drag-handle">
            <div class="bili-drag-pill"></div>
        </div>
        <div id="bili-corner-resize" title="拖动调整窗口宽高"></div>

        <div id="bili-login-modal"></div>
    `;
    document.body.appendChild(overlay);

    bindEvents();
    applyFabVisibility();
    syncToggleButtons();
}

function setCommentsExpanded(expanded) {
    state.commentsExpanded = Boolean(expanded);
    const box = document.getElementById('bili-video-box');
    const btn = document.getElementById('bili-expand-comments-btn');
    if (box) box.classList.toggle('bili-video-collapsed', state.commentsExpanded);
    if (btn) {
        btn.classList.toggle('active', state.commentsExpanded);
        btn.innerHTML = state.commentsExpanded
            ? '<i class="fa-solid fa-angles-down"></i><span>还原视频</span>'
            : '<i class="fa-solid fa-angles-up"></i><span>展开评论</span>';
    }
}

function bindEvents() {
    const overlay = document.getElementById('bili-overlay');
    const searchInput = document.getElementById('bili-search-input');
    const videoEl = document.getElementById('bili-video-el');
    const playerBody = document.getElementById('bili-player-body');

    document.getElementById('bili-close-btn').addEventListener('click', stopAndClose);
    document.getElementById('bili-player-close-btn').addEventListener('click', stopAndClose);
    document.getElementById('bili-mini-close').addEventListener('click', stopAndClose);
    document.getElementById('bili-login-btn').addEventListener('click', openLoginModal);

    document.getElementById('bili-back-btn').addEventListener('click', backToFeed);
    document.getElementById('bili-refresh-btn').addEventListener('click', () => loadFeed(true));

    document.getElementById('bili-size-btn').addEventListener('click', toggleHalfFull);
    document.getElementById('bili-player-size-btn').addEventListener('click', toggleHalfFull);
    document.getElementById('bili-minimize-btn').addEventListener('click', minimizeToMiniBar);
    document.getElementById('bili-player-minimize-btn').addEventListener('click', minimizeToMiniBar);
    document.getElementById('bili-bg-play-btn').addEventListener('click', minimizeToMiniBar);

    setupMiniBarDrag();
    document.getElementById('bili-mini-orb').addEventListener('click', () => {
        state.miniOrb = true;
        document.getElementById('bili-mini-bar').classList.add('bili-orb');
    });
    document.getElementById('bili-mini-expand').addEventListener('click', () => openDrawer('half'));
    document.getElementById('bili-mini-next').addEventListener('click', () => playNextInQueue());
    document.getElementById('bili-mini-play').addEventListener('click', () => {
        if (videoEl.paused) videoEl.play().catch(() => {});
        else videoEl.pause();
    });

    // Video state sync, audio card progress, danmaku, background keep-alive & comments auto-expand behavior
    const audioSeek = document.getElementById('bili-audio-seek');
    const audioTime = document.getElementById('bili-audio-time');
    const audioPlayBtn = document.getElementById('bili-audio-play-btn');
    const fmtClock = (sec) => {
        const s = Math.max(0, Math.floor(Number(sec) || 0));
        const m = Math.floor(s / 60);
        return `${m}:${String(s % 60).padStart(2, '0')}`;
    };
    audioPlayBtn.addEventListener('click', () => {
        if (videoEl.paused) videoEl.play().catch(() => {});
        else videoEl.pause();
    });
    audioSeek.addEventListener('input', () => {
        if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
            videoEl.currentTime = (Number(audioSeek.value) / 100) * videoEl.duration;
        }
    });

    videoEl.addEventListener('play', () => {
        state.shouldBePlaying = true;
        ensureKeepAliveAudio();
        updateMiniPlayIcon();
        audioPlayBtn.innerHTML = '<i class="fa-solid fa-pause"></i>';
        if ('mediaSession' in navigator) {
            try { navigator.mediaSession.playbackState = 'playing'; } catch { /* ignore */ }
        }
    });
    videoEl.addEventListener('pause', () => {
        if (!document.hidden) {
            state.shouldBePlaying = false;
            stopKeepAliveAudio();
        } else if (getSettings().bgKeepAlive && state.shouldBePlaying && state.currentVideo) {
            // Mobile browsers often auto-pause <video> right after switching apps; resume audio playback
            setTimeout(() => {
                if (document.hidden && state.shouldBePlaying && videoEl.paused) {
                    videoEl.play().catch(() => {});
                }
            }, 120);
        }
        updateMiniPlayIcon();
        audioPlayBtn.innerHTML = '<i class="fa-solid fa-play"></i>';
        if ('mediaSession' in navigator) {
            try { navigator.mediaSession.playbackState = videoEl.paused ? 'paused' : 'playing'; } catch { /* ignore */ }
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (!getSettings().bgKeepAlive || !state.currentVideo) return;
        if (document.hidden && state.shouldBePlaying && videoEl.paused) {
            videoEl.play().catch(() => {});
        }
    });
    videoEl.addEventListener('seeked', () => {
        clearDanmakuLayer();
        const t = videoEl.currentTime || 0;
        const list = state.danmaku.list;
        let idx = 0;
        while (idx < list.length && list[idx].time < t) idx++;
        state.danmaku.cursor = idx;
    });
    videoEl.addEventListener('timeupdate', () => {
        const t = videoEl.currentTime || 0;
        const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
        if (dur > 0) {
            audioSeek.value = String((t / dur) * 100);
            audioTime.textContent = `${fmtClock(t)} / ${fmtClock(dur)}`;
        } else {
            audioTime.textContent = `${fmtClock(t)} / 直播`;
        }
        if (!getSettings().showDanmaku || getSettings().audioOnly || state.currentVideo?.isLive) return;
        const list = state.danmaku.list;
        let spawned = 0;
        while (state.danmaku.cursor < list.length && list[state.danmaku.cursor].time <= t) {
            const dm = list[state.danmaku.cursor++];
            if (t - dm.time < 2 && spawned < 6) {
                spawnDanmaku(dm.text, dm.color);
                spawned++;
            }
        }
    });
    videoEl.addEventListener('ended', () => {
        if (getSettings().autoNext) {
            playNextInQueue();
        }
    });

    // Manual secondary expand toggle for comments
    document.getElementById('bili-expand-comments-btn').addEventListener('click', () => {
        setCommentsExpanded(!state.commentsExpanded);
    });

    // Only auto-expand comments on downward scroll when video is PAUSED
    playerBody.addEventListener('scroll', () => {
        if (videoEl.paused && !state.commentsExpanded && playerBody.scrollTop > 42) {
            setCommentsExpanded(true);
        }
    });

    // Swipe up/down on the middle area (controls strip + subtabs) to shrink/restore video to top
    [document.querySelector('.bili-controls-strip'), document.querySelector('.bili-subtabs')].forEach((bar) => {
        if (!bar) return;
        let sx = 0;
        let sy = 0;
        let tracking = false;
        bar.addEventListener('pointerdown', (e) => {
            if (e.target.closest('button')) return;
            tracking = true;
            sx = e.clientX;
            sy = e.clientY;
        });
        bar.addEventListener('pointermove', (e) => {
            if (!tracking) return;
            const dx = e.clientX - sx;
            const dy = e.clientY - sy;
            if (Math.abs(dy) > 22 && Math.abs(dy) > Math.abs(dx) * 1.3) {
                tracking = false;
                if (dy < 0) setCommentsExpanded(true);
                else setCommentsExpanded(false);
            }
        });
        const stopTrack = () => { tracking = false; };
        bar.addEventListener('pointerup', stopTrack);
        bar.addEventListener('pointercancel', stopTrack);
    });

    // Player strip toggles
    document.getElementById('bili-danmaku-btn').addEventListener('click', () => {
        const s = getSettings();
        s.showDanmaku = !s.showDanmaku;
        saveSettingsDebounced();
        syncToggleButtons();
        if (!s.showDanmaku) clearDanmakuLayer();
    });

    document.getElementById('bili-audio-mode-btn').addEventListener('click', () => {
        const s = getSettings();
        s.audioOnly = !s.audioOnly;
        saveSettingsDebounced();
        syncToggleButtons();
    });

    document.getElementById('bili-keepalive-btn').addEventListener('click', () => {
        const s = getSettings();
        s.bgKeepAlive = !s.bgKeepAlive;
        saveSettingsDebounced();
        syncToggleButtons();
        if (!s.bgKeepAlive) stopKeepAliveAudio();
        else if (!videoEl.paused) ensureKeepAliveAudio();
    });

    document.getElementById('bili-pip-btn').addEventListener('click', async () => {
        if (videoEl.readyState < 1) {
            if (typeof toastr !== 'undefined') toastr.info('请先开始播放视频后再开启画中画');
            return;
        }
        try {
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
                return;
            }
            if (document.pictureInPictureEnabled && !videoEl.disablePictureInPicture && typeof videoEl.requestPictureInPicture === 'function') {
                await videoEl.requestPictureInPicture();
                return;
            }
            if (typeof videoEl.webkitSupportsPresentationMode === 'function' && videoEl.webkitSupportsPresentationMode('picture-in-picture')) {
                const mode = videoEl.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture';
                videoEl.webkitSetPresentationMode(mode);
                return;
            }
        } catch {
            // Fall through to built-in floating mini-bar fallback
        }
        // Fallback when mobile WebView/browser doesn't allow system PiP
        minimizeToMiniBar();
        if (typeof toastr !== 'undefined') {
            toastr.info('当前浏览器不支持系统画中画，已切换为悬浮小窗（已开启保活）');
        }
    });

    document.getElementById('bili-autonext-btn').addEventListener('click', () => {
        const s = getSettings();
        s.autoNext = !s.autoNext;
        saveSettingsDebounced();
        syncToggleButtons();
    });

    document.getElementById('bili-next-btn').addEventListener('click', () => playNextInQueue());

    // Search
    document.getElementById('bili-search-btn').addEventListener('click', triggerSearch);
    searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            triggerSearch();
        }
    });

    // Feed tabs
    overlay.querySelectorAll('.bili-tab').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.mode = btn.dataset.mode;
            state.keyword = '';
            searchInput.value = '';
            updateActiveTab();
            loadFeed(true);
        });
    });

    // Player subtabs
    overlay.querySelectorAll('.bili-subtab').forEach((btn) => {
        btn.addEventListener('click', () => switchPlayerSubtab(btn.dataset.subtab));
    });

    // Drag either the feed header or player title bar to move the half-screen/floating window
    [document.getElementById('bili-feed-header'), document.getElementById('bili-player-topbar')].forEach((bar) => {
        if (!bar) return;
        let dragWinActive = false;
        let startX = 0;
        let startY = 0;
        let startTop = 0;
        let startLeft = 0;
        bar.addEventListener('pointerdown', (e) => {
            if (state.viewSize !== 'half') return;
            if (e.target.closest('button, a, input')) return;
            dragWinActive = true;
            const rect = overlay.getBoundingClientRect();
            startX = e.clientX;
            startY = e.clientY;
            startTop = rect.top;
            startLeft = rect.left;
            bar.setPointerCapture(e.pointerId);
        });
        bar.addEventListener('pointermove', (e) => {
            if (!dragWinActive) return;
            const maxTop = Math.max(40, window.innerHeight - overlay.offsetHeight - 8);
            const nextTop = Math.min(maxTop, Math.max(0, startTop + (e.clientY - startY)));
            state.halfTopPx = nextTop;
            overlay.style.setProperty('--bili-half-top', `${Math.round(nextTop)}px`);

            const maxLeft = Math.max(0, window.innerWidth - overlay.offsetWidth);
            if (maxLeft > 4) {
                const nextLeft = Math.min(maxLeft, Math.max(0, startLeft + (e.clientX - startX)));
                state.halfLeftPx = nextLeft;
                overlay.style.setProperty('--bili-half-left', `${Math.round(nextLeft)}px`);
                overlay.style.setProperty('--bili-half-right', 'auto');
            }
        });
        const endWinDrag = () => { dragWinActive = false; };
        bar.addEventListener('pointerup', endWinDrag);
        bar.addEventListener('pointercancel', endWinDrag);
    });

    // Bottom drag handle: resize height (can pull much higher up, min 140px)
    const bottomHandle = document.getElementById('bili-resize-handle');
    let dragHeightActive = false;
    bottomHandle.addEventListener('pointerdown', (e) => {
        dragHeightActive = true;
        bottomHandle.setPointerCapture(e.pointerId);
    });
    bottomHandle.addEventListener('pointermove', (e) => {
        if (!dragHeightActive) return;
        const newHeight = Math.min(window.innerHeight - state.halfTopPx - 8, Math.max(140, e.clientY - state.halfTopPx));
        overlay.style.setProperty('--bili-half-height', `${Math.round(newHeight)}px`);
    });
    const endHeightDrag = () => { dragHeightActive = false; };
    bottomHandle.addEventListener('pointerup', endHeightDrag);
    bottomHandle.addEventListener('pointercancel', endHeightDrag);

    // Corner resize handle (width + height on both mobile & desktop)
    const cornerHandle = document.getElementById('bili-corner-resize');
    let dragCornerActive = false;
    let cStartX = 0;
    let cStartY = 0;
    let cStartW = 0;
    let cStartH = 0;
    let cStartLeft = 0;
    cornerHandle.addEventListener('pointerdown', (e) => {
        dragCornerActive = true;
        const rect = overlay.getBoundingClientRect();
        cStartX = e.clientX;
        cStartY = e.clientY;
        cStartW = rect.width;
        cStartH = rect.height;
        cStartLeft = rect.left;
        state.halfLeftPx = cStartLeft;
        overlay.style.setProperty('--bili-half-left', `${Math.round(cStartLeft)}px`);
        overlay.style.setProperty('--bili-half-right', 'auto');
        cornerHandle.setPointerCapture(e.pointerId);
    });
    cornerHandle.addEventListener('pointermove', (e) => {
        if (!dragCornerActive) return;
        const maxW = Math.max(240, window.innerWidth - cStartLeft - 4);
        const maxH = Math.max(140, window.innerHeight - state.halfTopPx - 8);
        const nextW = Math.min(maxW, Math.max(220, cStartW + (e.clientX - cStartX)));
        const nextH = Math.min(maxH, Math.max(140, cStartH + (e.clientY - cStartY)));
        overlay.style.setProperty('--bili-half-width', `${Math.round(nextW)}px`);
        overlay.style.setProperty('--bili-half-height', `${Math.round(nextH)}px`);
    });
    const endCornerDrag = () => { dragCornerActive = false; };
    cornerHandle.addEventListener('pointerup', endCornerDrag);
    cornerHandle.addEventListener('pointercancel', endCornerDrag);

    // Extensions menu item
    const extMenu = document.getElementById('extensionsMenu');
    if (extMenu && !document.getElementById('bili-menu-item')) {
        const item = document.createElement('div');
        item.id = 'bili-menu-item';
        item.className = 'list-group-item flex-container flexGap5';
        item.innerHTML = '<i class="fa-solid fa-tv"></i><span>Bilibili 刷视频</span>';
        item.addEventListener('click', () => openDrawer(getSettings().defaultSize));
        extMenu.appendChild(item);
    }
}

function setupMiniBarDrag() {
    const miniBar = document.getElementById('bili-mini-bar');
    const dragZone = document.getElementById('bili-mini-drag');
    let active = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    dragZone.addEventListener('pointerdown', (e) => {
        active = true;
        moved = false;
        const rect = miniBar.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        origLeft = rect.left;
        origTop = rect.top;
        dragZone.setPointerCapture(e.pointerId);
    });

    dragZone.addEventListener('pointermove', (e) => {
        if (!active) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (Math.abs(dx) > 5 || Math.abs(dy) > 5) moved = true;
        if (!moved) return;
        const maxLeft = Math.max(4, window.innerWidth - miniBar.offsetWidth - 4);
        const maxTop = Math.max(4, window.innerHeight - miniBar.offsetHeight - 4);
        const nextLeft = Math.min(maxLeft, Math.max(4, origLeft + dx));
        const nextTop = Math.min(maxTop, Math.max(4, origTop + dy));
        miniBar.style.left = `${Math.round(nextLeft)}px`;
        miniBar.style.top = `${Math.round(nextTop)}px`;
        miniBar.style.right = 'auto';
        miniBar.style.bottom = 'auto';
    });

    const onUp = () => {
        if (active && !moved) {
            if (state.miniOrb) {
                state.miniOrb = false;
                miniBar.classList.remove('bili-orb');
            } else {
                openDrawer(state.viewSize === 'full' ? 'full' : 'half');
            }
        }
        active = false;
    };
    dragZone.addEventListener('pointerup', onUp);
    dragZone.addEventListener('pointercancel', () => { active = false; });
}

function ensureKeepAliveAudio() {
    if (!getSettings().bgKeepAlive) return;
    try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        if (!state.keepAliveCtx) {
            const ctx = new AC();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            gain.gain.value = 0.0001; // inaudible keep-alive pulse
            osc.frequency.value = 1;
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            state.keepAliveCtx = ctx;
        } else if (state.keepAliveCtx.state === 'suspended') {
            state.keepAliveCtx.resume().catch(() => {});
        }
    } catch { /* ignore */ }
}

function stopKeepAliveAudio() {
    if (state.keepAliveCtx) {
        try {
            state.keepAliveCtx.close();
        } catch { /* ignore */ }
        state.keepAliveCtx = null;
    }
}

function syncToggleButtons() {
    const s = getSettings();
    document.getElementById('bili-danmaku-btn')?.classList.toggle('active', s.showDanmaku);
    document.getElementById('bili-danmaku-layer')?.classList.toggle('bili-dm-hidden', !s.showDanmaku);
    document.getElementById('bili-audio-mode-btn')?.classList.toggle('active', s.audioOnly);
    document.getElementById('bili-video-box')?.classList.toggle('bili-audio-mode', s.audioOnly);
    document.getElementById('bili-keepalive-btn')?.classList.toggle('active', s.bgKeepAlive);
    document.getElementById('bili-autonext-btn')?.classList.toggle('active', s.autoNext);
}

function clearDanmakuLayer() {
    const layer = document.getElementById('bili-danmaku-layer');
    if (layer) layer.innerHTML = '';
    state.danmaku.laneNextFree.fill(0);
}

function stopLiveDanmaku() {
    if (state.liveDanmuSource) {
        try {
            state.liveDanmuSource.close();
        } catch { /* ignore */ }
        state.liveDanmuSource = null;
    }
}

function spawnDanmaku(text, color = '#ffffff') {
    const layer = document.getElementById('bili-danmaku-layer');
    if (!layer || !getSettings().showDanmaku || getSettings().audioOnly) return;
    if (layer.childElementCount > 45) return;

    const now = Date.now();
    const lanes = state.danmaku.laneNextFree;
    let lane = 0;
    let earliest = Infinity;
    for (let i = 0; i < lanes.length; i++) {
        if (lanes[i] <= now) {
            lane = i;
            break;
        }
        if (lanes[i] < earliest) {
            earliest = lanes[i];
            lane = i;
        }
    }
    lanes[lane] = now + 1500;

    const el = document.createElement('span');
    el.className = 'bili-dm-item';
    el.textContent = text;
    el.style.color = color || '#ffffff';
    el.style.top = `${6 + lane * 20}px`;
    layer.appendChild(el);

    const dist = (layer.clientWidth || 360) + el.offsetWidth + 30;
    const durationSec = 5.8 + Math.min(2.2, el.offsetWidth / 120);
    el.style.transition = `transform ${durationSec.toFixed(2)}s linear`;
    requestAnimationFrame(() => {
        el.style.transform = `translateX(-${dist}px)`;
    });
    setTimeout(() => el.remove(), durationSec * 1000 + 150);
}

async function loadVideoDanmaku(cid) {
    state.danmaku.list = [];
    state.danmaku.cursor = 0;
    clearDanmakuLayer();
    if (!cid) return;
    try {
        const data = await fetchJsonSafe(`${API_BASE}/danmaku?cid=${cid}`);
        state.danmaku.list = Array.isArray(data.list) ? data.list : [];
    } catch {
        // ignore danmaku load failure silently
    }
}

function startLiveDanmaku(roomId) {
    stopLiveDanmaku();
    clearDanmakuLayer();
    const commentsEl = document.getElementById('bili-comments-panel');
    commentsEl.innerHTML = '<div class="bili-comments-toolbar"><span>实时直播弹幕</span></div><div id="bili-live-dm-list" style="display:flex;flex-direction:column;gap:6px;font-size:12.5px;"></div>';

    const es = new EventSource(`${API_BASE}/live/danmaku?room_id=${roomId}`);
    state.liveDanmuSource = es;
    es.onmessage = (ev) => {
        try {
            const msg = JSON.parse(ev.data);
            if (!msg?.text) return;
            spawnDanmaku(msg.text, msg.color);
            const listEl = document.getElementById('bili-live-dm-list');
            if (listEl) {
                const row = document.createElement('div');
                row.innerHTML = `<span style="color:#ff9db9;font-weight:600;">${escapeHtml(msg.uname || '观众')}：</span><span>${escapeHtml(msg.text)}</span>`;
                listEl.appendChild(row);
                while (listEl.childElementCount > 80) {
                    listEl.firstElementChild.remove();
                }
            }
        } catch { /* ignore */ }
    };
}

function updateMiniPlayIcon() {
    const videoEl = document.getElementById('bili-video-el');
    const btn = document.getElementById('bili-mini-play');
    if (!videoEl || !btn) return;
    btn.innerHTML = videoEl.paused
        ? '<i class="fa-solid fa-play"></i>'
        : '<i class="fa-solid fa-pause"></i>';
}

function applySizeMode(mode) {
    const overlay = document.getElementById('bili-overlay');
    const miniBar = document.getElementById('bili-mini-bar');
    state.viewSize = mode;

    if (mode === 'mini') {
        overlay.classList.remove('bili-open');
        miniBar.classList.add('bili-open');
        miniBar.classList.toggle('bili-orb', state.miniOrb);
        updateMiniBarInfo();
    } else {
        miniBar.classList.remove('bili-open');
        overlay.classList.add('bili-open');
        overlay.classList.toggle('bili-half', mode === 'half');
        if (mode === 'half') {
            overlay.style.setProperty('--bili-half-top', `${Math.round(state.halfTopPx)}px`);
            if (state.halfLeftPx !== null) {
                overlay.style.setProperty('--bili-half-left', `${Math.round(state.halfLeftPx)}px`);
                overlay.style.setProperty('--bili-half-right', 'auto');
            }
        }
        const iconHtml = mode === 'half'
            ? '<i class="fa-solid fa-expand"></i>'
            : '<i class="fa-solid fa-compress"></i>';
        document.getElementById('bili-size-btn').innerHTML = iconHtml;
        document.getElementById('bili-player-size-btn').innerHTML = iconHtml;
    }
}

function toggleHalfFull() {
    applySizeMode(state.viewSize === 'half' ? 'full' : 'half');
}

function minimizeToMiniBar() {
    state.miniOrb = false;
    applySizeMode('mini');
}

function updateMiniBarInfo() {
    const v = state.currentVideo;
    const titleEl = document.getElementById('bili-mini-title');
    const subEl = document.getElementById('bili-mini-sub');
    const coverEl = document.getElementById('bili-mini-cover');

    if (v) {
        titleEl.textContent = v.title;
        subEl.textContent = `UP: ${v.owner?.name || ''}`;
        coverEl.src = proxyImg(v.pic);
    } else {
        titleEl.textContent = 'Bilibili';
        subEl.textContent = '点击展开';
        coverEl.removeAttribute('src');
    }
    updateMiniPlayIcon();
}

function applyFabVisibility() {
    const fab = document.getElementById('bili-fab');
    if (!fab) return;
    fab.classList.toggle('bili-hidden', !getSettings().showFab);
}

function updateActiveTab() {
    document.querySelectorAll('#bili-overlay .bili-tab').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.mode === state.mode);
    });
}

function destroyHls() {
    if (state.hlsInstance) {
        try {
            state.hlsInstance.destroy();
        } catch { /* ignore */ }
        state.hlsInstance = null;
    }
}

async function ensureHlsLib() {
    if (window.Hls) return window.Hls;
    await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.18/dist/hls.min.js';
        script.onload = resolve;
        script.onerror = () => reject(new Error('hls.js 加载失败'));
        document.head.appendChild(script);
    });
    return window.Hls;
}

function stopAndClose() {
    state.shouldBePlaying = false;
    stopKeepAliveAudio();
    destroyHls();
    stopLiveDanmaku();
    clearDanmakuLayer();
    const videoEl = document.getElementById('bili-video-el');
    if (videoEl) {
        videoEl.pause();
        videoEl.removeAttribute('src');
        videoEl.load();
    }
    state.currentVideo = null;
    setCommentsExpanded(false);
    closeLoginModal();
    document.getElementById('bili-player-view').classList.remove('active');
    document.getElementById('bili-feed-view').style.display = 'flex';
    document.getElementById('bili-overlay').classList.remove('bili-open');
    document.getElementById('bili-mini-bar').classList.remove('bili-open');
}

function backToFeed() {
    state.shouldBePlaying = false;
    stopKeepAliveAudio();
    destroyHls();
    stopLiveDanmaku();
    clearDanmakuLayer();
    const videoEl = document.getElementById('bili-video-el');
    if (videoEl) {
        videoEl.pause();
        videoEl.removeAttribute('src');
        videoEl.load();
    }
    setCommentsExpanded(false);
    document.getElementById('bili-player-view').classList.remove('active');
    document.getElementById('bili-feed-view').style.display = 'flex';
}

function triggerSearch() {
    const q = document.getElementById('bili-search-input').value.trim();
    if (!q) return;
    const bvMatch = q.match(/^(BV[0-9A-Za-z]+)$/);
    if (bvMatch) {
        openVideo(bvMatch[1]);
        return;
    }
    state.searchScope = state.mode === 'bangumi' ? 'bangumi' : state.mode === 'live' ? 'live' : 'video';
    state.mode = 'search';
    state.keyword = q;
    updateActiveTab();
    loadFeed(true);
}

async function openDrawer(preferredSize = 'half') {
    applySizeMode(preferredSize === 'full' ? 'full' : 'half');

    if (state.pluginAvailable === null) {
        state.pluginAvailable = await checkPluginHealth();
        if (state.pluginAvailable) {
            await syncSessdataToServer();
            await refreshLoginStatus();
        }
    }

    if (!state.pluginAvailable) {
        document.getElementById('bili-feed-content').innerHTML = `
            <div class="bili-status">
                后端代理插件 <code>bilibili-proxy</code> 尚未启动。<br/>
                请确认 <code>config.yaml</code> 中 <code>enableServerPlugins: true</code> 并<strong>重启酒馆服务</strong>后再刷新页面。
            </div>
        `;
        return;
    }

    if (state.items.length === 0) {
        loadFeed(true);
    }
}

async function loadFeed(reset = false) {
    if (state.loading) return;
    state.loading = true;

    if (reset) {
        state.page = 1;
        state.items = [];
        document.getElementById('bili-feed-content').innerHTML = '<div class="bili-status">加载中...</div>';
    }

    try {
        let url = '';
        if (state.mode === 'rcmd') {
            url = `${API_BASE}/rcmd?page=${state.page}`;
        } else if (state.mode === 'popular') {
            url = `${API_BASE}/popular?type=popular&page=${state.page}`;
        } else if (state.mode === 'ranking') {
            url = `${API_BASE}/popular?type=ranking&page=${state.page}`;
        } else if (state.mode === 'bangumi') {
            url = `${API_BASE}/bangumi/list?page=${state.page}`;
        } else if (state.mode === 'live') {
            url = `${API_BASE}/live/list?page=${state.page}`;
        } else if (state.mode === 'search') {
            url = `${API_BASE}/search?keyword=${encodeURIComponent(state.keyword)}&page=${state.page}&scope=${state.searchScope || 'video'}`;
        }

        const data = await fetchJsonSafe(url);

        const newItems = Array.isArray(data.items) ? data.items : [];
        state.items = reset ? newItems : [...state.items, ...newItems];
        renderFeed(newItems.length > 0);
        return newItems;
    } catch (err) {
        document.getElementById('bili-feed-content').innerHTML = `
            <div class="bili-status">
                加载失败：${escapeHtml(err.message)}<br/>
                <button class="bili-btn" style="margin-top:10px;" id="bili-retry-btn">重试</button>
            </div>
        `;
        document.getElementById('bili-retry-btn')?.addEventListener('click', () => loadFeed(true));
        return [];
    } finally {
        state.loading = false;
    }
}

function renderFeed(hasMore) {
    const container = document.getElementById('bili-feed-content');
    if (state.items.length === 0) {
        container.innerHTML = '<div class="bili-status">没有找到相关视频</div>';
        return;
    }

    const cardsHtml = state.items.map((item) => {
        const isBangumi = item.itemType === 'bangumi';
        const isLive = item.itemType === 'live';
        const dataAttr = isBangumi
            ? `data-type="bangumi" data-season="${item.seasonId}"`
            : isLive
                ? `data-type="live" data-room="${item.roomId}"`
                : `data-type="video" data-bvid="${escapeHtml(item.bvid)}"`;
        const leftMeta = isLive
            ? `🔴 ${formatCount(item.play)}`
            : isBangumi
                ? escapeHtml(item.play || '番剧')
                : `▶ ${formatCount(item.play)}`;

        return `
            <div class="bili-card" ${dataAttr}>
                <div class="bili-thumb-wrap">
                    <img class="bili-thumb" loading="lazy" src="${proxyImg(item.pic)}" alt="" />
                    <div class="bili-thumb-meta">
                        <span>${leftMeta}</span>
                        <span>${escapeHtml(item.duration)}</span>
                    </div>
                </div>
                <div class="bili-card-info">
                    <div class="bili-card-title">${escapeHtml(item.title)}</div>
                    <div class="bili-card-author">${isLive ? '主播' : isBangumi ? '' : 'UP: '}${escapeHtml(item.author)}</div>
                </div>
            </div>
        `;
    }).join('');

    container.innerHTML = `
        <div class="bili-grid">${cardsHtml}</div>
        ${hasMore ? '<div class="bili-load-more-wrap"><button id="bili-load-more" class="bili-btn">加载更多</button></div>' : ''}
    `;

    container.querySelectorAll('.bili-card').forEach((card) => {
        card.addEventListener('click', () => {
            const t = card.dataset.type;
            if (t === 'bangumi') openBangumi(Number(card.dataset.season));
            else if (t === 'live') openLive(Number(card.dataset.room));
            else openVideo(card.dataset.bvid);
        });
    });

    document.getElementById('bili-load-more')?.addEventListener('click', () => {
        state.page += 1;
        loadFeed(false);
    });
}

function updateAudioCard(v) {
    const titleEl = document.getElementById('bili-audio-title');
    const coverEl = document.getElementById('bili-audio-cover');
    if (titleEl) titleEl.textContent = v?.title || '仅音频播放中';
    if (coverEl) {
        if (v?.pic) coverEl.src = proxyImg(v.pic);
        else coverEl.removeAttribute('src');
    }
}

function updateMediaSession(v) {
    updateAudioCard(v);
    if (!('mediaSession' in navigator)) return;
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: v.title,
            artist: v.owner?.name || 'Bilibili',
            album: 'SillyTavern B站伴侣',
            artwork: v.pic ? [{ src: proxyImg(v.pic), sizes: '512x512', type: 'image/jpeg' }] : [],
        });
        const videoEl = document.getElementById('bili-video-el');
        navigator.mediaSession.setActionHandler('play', () => videoEl.play().catch(() => {}));
        navigator.mediaSession.setActionHandler('pause', () => videoEl.pause());
        navigator.mediaSession.setActionHandler('nexttrack', () => playNextInQueue());
    } catch {
        // ignore
    }
}

async function playNextInQueue() {
    const v = state.currentVideo;
    if (v?.isBangumi && Array.isArray(v.pages) && v.pages.length > 1) {
        const idx = v.pages.findIndex((p) => p.epId === v.epId);
        if (idx >= 0 && idx + 1 < v.pages.length) {
            await openBangumi(v.seasonId, v.pages[idx + 1].epId);
            return;
        }
    }
    if (v && !v.isBangumi && Array.isArray(v.pages) && v.pages.length > 1) {
        const idx = v.pages.findIndex((p) => p.cid === v.cid);
        if (idx >= 0 && idx + 1 < v.pages.length) {
            await openVideo(v.bvid, v.pages[idx + 1].cid);
            return;
        }
    }

    if (state.items.length === 0) return;
    const curIdx = v ? state.items.findIndex((it) => (it.bvid && it.bvid === v.bvid) || (it.seasonId && it.seasonId === v.seasonId) || (it.roomId && it.roomId === v.roomId)) : -1;
    const openItem = async (it) => {
        if (it.itemType === 'bangumi') return openBangumi(it.seasonId);
        if (it.itemType === 'live') return openLive(it.roomId);
        return openVideo(it.bvid);
    };
    if (curIdx >= 0 && curIdx + 1 < state.items.length) {
        await openItem(state.items[curIdx + 1]);
        return;
    }

    state.page += 1;
    const added = await loadFeed(false);
    if (added && added.length > 0) {
        await openItem(added[0]);
    } else if (state.items.length > 0) {
        await openItem(state.items[0]);
    }
}

function switchPlayerSubtab(tab) {
    state.playerTab = tab;
    document.querySelectorAll('#bili-overlay .bili-subtab').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.subtab === tab);
    });
    document.getElementById('bili-video-details').style.display = tab === 'info' ? 'flex' : 'none';
    document.getElementById('bili-comments-panel').style.display = tab === 'comments' ? 'flex' : 'none';
    document.getElementById('bili-player-body').scrollTop = 0;

    if (tab === 'comments' && state.currentVideo && state.comments.oid !== state.currentVideo.aid) {
        loadComments(state.currentVideo.aid, true);
    }
}

async function openVideo(bvid, cid = null) {
    destroyHls();
    stopLiveDanmaku();
    clearDanmakuLayer();
    const feedView = document.getElementById('bili-feed-view');
    const playerView = document.getElementById('bili-player-view');
    const detailsEl = document.getElementById('bili-video-details');
    const commentsEl = document.getElementById('bili-comments-panel');
    const videoEl = document.getElementById('bili-video-el');

    feedView.style.display = 'none';
    playerView.classList.add('active');
    setCommentsExpanded(false);
    switchPlayerSubtab('comments');
    commentsEl.innerHTML = '<div class="bili-status">正在解析视频与评论...</div>';
    document.getElementById('bili-ext-link').href = `https://www.bilibili.com/video/${encodeURIComponent(bvid)}`;

    try {
        const q = cid ? `bvid=${encodeURIComponent(bvid)}&cid=${cid}` : `bvid=${encodeURIComponent(bvid)}`;
        const data = await fetchJsonSafe(`${API_BASE}/video?${q}`);

        const v = data.video;
        state.currentVideo = v;
        state.comments = { oid: 0, page: 1, sort: state.comments.sort, total: 0, list: [], loading: false };
        document.getElementById('bili-comments-tab-btn').textContent = '评论';

        document.getElementById('bili-player-header-title').textContent = v.title;
        videoEl.poster = proxyImg(v.pic);
        videoEl.src = v.streamUrl;
        videoEl.load();
        videoEl.play().catch(() => {});
        syncToggleButtons();
        updateMediaSession(v);
        if (state.viewSize === 'mini') updateMiniBarInfo();

        const pagesHtml = v.pages && v.pages.length > 1
            ? `
                <div style="font-size:12.5px;font-weight:600;margin-top:2px;">选集 (${v.pages.length})</div>
                <div class="bili-pages-list">
                    ${v.pages.map((p) => `
                        <button class="bili-page-chip ${p.cid === v.cid ? 'active' : ''}" data-cid="${p.cid}">
                            P${p.page} ${escapeHtml(p.part)}
                        </button>
                    `).join('')}
                </div>
            `
            : '';

        detailsEl.innerHTML = `
            <div class="bili-video-title">${escapeHtml(v.title)}</div>
            <div class="bili-video-stats">
                <span>UP: ${escapeHtml(v.owner.name)}</span>
                <span>▶ ${formatCount(v.stat.view)}</span>
                <span>👍 ${formatCount(v.stat.like)}</span>
                <span>💬 ${formatCount(v.stat.danmaku)}</span>
            </div>
            ${pagesHtml}
            ${v.desc ? `<div class="bili-video-desc">${escapeHtml(v.desc)}</div>` : ''}
        `;

        detailsEl.querySelectorAll('.bili-page-chip').forEach((chip) => {
            chip.addEventListener('click', () => openVideo(v.bvid, Number(chip.dataset.cid)));
        });

        loadComments(v.aid, true);
        loadVideoDanmaku(v.cid);
    } catch (err) {
        commentsEl.innerHTML = `<div class="bili-status">视频加载失败：${escapeHtml(err.message)}</div>`;
    }
}

async function openBangumi(seasonId, epId = 0) {
    destroyHls();
    stopLiveDanmaku();
    clearDanmakuLayer();
    const feedView = document.getElementById('bili-feed-view');
    const playerView = document.getElementById('bili-player-view');
    const detailsEl = document.getElementById('bili-video-details');
    const commentsEl = document.getElementById('bili-comments-panel');
    const videoEl = document.getElementById('bili-video-el');

    feedView.style.display = 'none';
    playerView.classList.add('active');
    setCommentsExpanded(false);
    switchPlayerSubtab('info');
    detailsEl.innerHTML = '<div class="bili-status">正在解析番剧剧集...</div>';
    document.getElementById('bili-ext-link').href = `https://www.bilibili.com/bangumi/play/ss${seasonId}`;

    try {
        const q = epId ? `season_id=${seasonId}&ep_id=${epId}` : `season_id=${seasonId}`;
        const data = await fetchJsonSafe(`${API_BASE}/bangumi/detail?${q}`);

        const v = data.video;
        state.currentVideo = v;
        state.comments = { oid: 0, page: 1, sort: state.comments.sort, total: 0, list: [], loading: false };
        document.getElementById('bili-comments-tab-btn').textContent = '评论';

        document.getElementById('bili-player-header-title').textContent = v.title;
        videoEl.poster = proxyImg(v.pic);
        videoEl.src = v.streamUrl;
        videoEl.load();
        videoEl.play().catch(() => {});
        syncToggleButtons();
        updateMediaSession(v);
        if (state.viewSize === 'mini') updateMiniBarInfo();

        const epsHtml = v.pages && v.pages.length > 0
            ? `
                <div style="font-size:12.5px;font-weight:600;margin-top:2px;">选集 (${v.pages.length})</div>
                <div class="bili-pages-list">
                    ${v.pages.map((p) => `
                        <button class="bili-page-chip ${p.epId === v.epId ? 'active' : ''}" data-epid="${p.epId}">
                            ${escapeHtml(p.part)}${p.badge ? ` (${escapeHtml(p.badge)})` : ''}
                        </button>
                    `).join('')}
                </div>
            `
            : '';

        detailsEl.innerHTML = `
            <div class="bili-video-title">${escapeHtml(v.title)}</div>
            <div class="bili-video-stats">
                <span>${escapeHtml(v.owner.name)}</span>
                <span>▶ ${formatCount(v.stat.view)}</span>
                <span>❤ ${formatCount(v.stat.like)}</span>
            </div>
            ${epsHtml}
            ${v.desc ? `<div class="bili-video-desc">${escapeHtml(v.desc)}</div>` : ''}
        `;

        detailsEl.querySelectorAll('.bili-page-chip').forEach((chip) => {
            chip.addEventListener('click', () => openBangumi(v.seasonId, Number(chip.dataset.epid)));
        });

        if (v.aid) loadComments(v.aid, true);
        loadVideoDanmaku(v.cid);
    } catch (err) {
        detailsEl.innerHTML = `<div class="bili-status">番剧加载失败：${escapeHtml(err.message)}</div>`;
    }
}

async function openLive(roomId) {
    destroyHls();
    stopLiveDanmaku();
    clearDanmakuLayer();
    const feedView = document.getElementById('bili-feed-view');
    const playerView = document.getElementById('bili-player-view');
    const detailsEl = document.getElementById('bili-video-details');
    const commentsEl = document.getElementById('bili-comments-panel');
    const videoEl = document.getElementById('bili-video-el');

    feedView.style.display = 'none';
    playerView.classList.add('active');
    setCommentsExpanded(false);
    switchPlayerSubtab('info');
    detailsEl.innerHTML = '<div class="bili-status">正在连接直播间...</div>';
    commentsEl.innerHTML = '<div class="bili-status">直播间暂不支持评论区</div>';
    document.getElementById('bili-ext-link').href = `https://live.bilibili.com/${roomId}`;

    try {
        const data = await fetchJsonSafe(`${API_BASE}/live/play?room_id=${roomId}`);

        const live = data.live;
        state.currentVideo = {
            isLive: true,
            roomId: live.roomId,
            title: live.title,
            pic: live.cover,
            owner: { name: live.uname },
        };

        document.getElementById('bili-player-header-title').textContent = `[直播] ${live.title}`;
        videoEl.poster = proxyImg(live.cover);

        if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
            videoEl.src = live.m3u8Url;
            videoEl.play().catch(() => {});
        } else {
            const Hls = await ensureHlsLib();
            if (Hls && Hls.isSupported()) {
                const hls = new Hls({ lowLatencyMode: true });
                state.hlsInstance = hls;
                hls.loadSource(live.m3u8Url);
                hls.attachMedia(videoEl);
                hls.on(Hls.Events.MANIFEST_PARSED, () => {
                    videoEl.play().catch(() => {});
                });
            } else {
                throw new Error('当前浏览器不支持 HLS 直播流播放');
            }
        }

        syncToggleButtons();
        updateMediaSession(state.currentVideo);
        if (state.viewSize === 'mini') updateMiniBarInfo();

        detailsEl.innerHTML = `
            <div class="bili-video-title">${escapeHtml(live.title)}</div>
            <div class="bili-video-stats">
                <span>主播: ${escapeHtml(live.uname)}</span>
                <span>分区: ${escapeHtml(live.areaName)}</span>
                <span>🔴 人气 ${formatCount(live.online)}</span>
            </div>
            ${live.desc ? `<div class="bili-video-desc">${escapeHtml(live.desc.replace(/<[^>]+>/g, ''))}</div>` : ''}
        `;

        startLiveDanmaku(live.roomId);
    } catch (err) {
        detailsEl.innerHTML = `<div class="bili-status">直播加载失败：${escapeHtml(err.message)}</div>`;
    }
}

async function loadComments(oid, reset = false) {
    if (!oid || state.comments.loading) return;
    state.comments.loading = true;
    const panel = document.getElementById('bili-comments-panel');

    if (reset) {
        state.comments.oid = oid;
        state.comments.page = 1;
        state.comments.list = [];
        panel.innerHTML = '<div class="bili-status">加载评论中...</div>';
    }

    try {
        const data = await fetchJsonSafe(`${API_BASE}/comments?oid=${oid}&pn=${state.comments.page}&sort=${state.comments.sort}`);

        const newReplies = Array.isArray(data.replies) ? data.replies : [];
        state.comments.total = data.total || state.comments.total;
        state.comments.list = reset ? newReplies : [...state.comments.list, ...newReplies];
        document.getElementById('bili-comments-tab-btn').textContent = `评论 (${formatCount(state.comments.total)})`;
        renderComments(newReplies.length > 0);
    } catch (err) {
        panel.innerHTML = `<div class="bili-status">评论加载失败：${escapeHtml(err.message)}</div>`;
    } finally {
        state.comments.loading = false;
    }
}

function renderComments(hasMore) {
    const panel = document.getElementById('bili-comments-panel');
    const c = state.comments;

    const loginHint = !state.user.isLogin
        ? `<div style="font-size:11.5px;padding:6px 10px;border-radius:8px;background:rgba(251,114,153,0.12);color:#ff9db9;display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span>未登录时 B 站仅返回部分热评</span>
            <button class="bili-pill-btn active" id="bili-comment-login-btn" style="height:22px;font-size:11px;">去登录</button>
           </div>`
        : '';

    const sortBar = `
        ${loginHint}
        <div class="bili-comments-toolbar">
            <span>共 ${formatCount(c.total)} 条评论</span>
            <div style="display:flex;gap:6px;">
                <button class="bili-pill-btn ${c.sort === 2 ? 'active' : ''}" id="bili-sort-hot">按热度</button>
                <button class="bili-pill-btn ${c.sort === 0 ? 'active' : ''}" id="bili-sort-new">按时间</button>
            </div>
        </div>
    `;

    if (c.list.length === 0) {
        panel.innerHTML = `${sortBar}<div class="bili-status">暂无评论</div>`;
    } else {
        const listHtml = c.list.map((r) => {
            const subHtml = r.subReplies && r.subReplies.length > 0
                ? `<div class="bili-subreplies">
                    ${r.subReplies.map((s) => `<div><b>${escapeHtml(s.uname)}：</b>${escapeHtml(s.message)}</div>`).join('')}
                    ${r.subCount > r.subReplies.length ? `<div style="opacity:0.65;">共 ${r.subCount} 条回复</div>` : ''}
                </div>`
                : '';

            return `
                <div class="bili-comment-item">
                    <img class="bili-comment-avatar" loading="lazy" src="${proxyImg(r.avatar)}" alt="" />
                    <div class="bili-comment-body">
                        <div class="bili-comment-user">
                            <span>${escapeHtml(r.uname)}</span>
                            <span class="bili-badge">Lv${r.level}</span>
                            ${r.isPinned ? '<span class="bili-badge">置顶</span>' : ''}
                            ${r.upLike ? '<span class="bili-badge">UP赞过</span>' : ''}
                        </div>
                        <div class="bili-comment-text">${escapeHtml(r.message)}</div>
                        <div class="bili-comment-meta">
                            <span>👍 ${formatCount(r.like)}</span>
                            <span>${formatTime(r.ctime)}</span>
                            ${r.location ? `<span>${escapeHtml(r.location)}</span>` : ''}
                        </div>
                        ${subHtml}
                    </div>
                </div>
            `;
        }).join('');

        panel.innerHTML = `
            ${sortBar}
            <div>${listHtml}</div>
            ${hasMore ? '<div class="bili-load-more-wrap"><button id="bili-comments-more" class="bili-btn">加载更多评论</button></div>' : ''}
        `;
    }

    document.getElementById('bili-comment-login-btn')?.addEventListener('click', openLoginModal);
    document.getElementById('bili-sort-hot')?.addEventListener('click', () => {
        if (state.comments.sort === 2) return;
        state.comments.sort = 2;
        loadComments(state.comments.oid, true);
    });
    document.getElementById('bili-sort-new')?.addEventListener('click', () => {
        if (state.comments.sort === 0) return;
        state.comments.sort = 0;
        loadComments(state.comments.oid, true);
    });
    document.getElementById('bili-comments-more')?.addEventListener('click', () => {
        state.comments.page += 1;
        loadComments(state.comments.oid, false);
    });
}

function closeLoginModal() {
    if (state.qrTimer) {
        clearInterval(state.qrTimer);
        state.qrTimer = null;
    }
    const modal = document.getElementById('bili-login-modal');
    if (modal) {
        modal.classList.remove('open');
        modal.innerHTML = '';
    }
}

async function openLoginModal() {
    const modal = document.getElementById('bili-login-modal');
    modal.classList.add('open');

    if (state.user.isLogin) {
        modal.innerHTML = `
            <div style="font-size:16px;font-weight:700;margin-bottom:8px;">已登录 Bilibili</div>
            <div style="font-size:14px;margin-bottom:14px;">当前账号：<b>${escapeHtml(state.user.uname)}</b></div>
            <div style="display:flex;gap:10px;">
                <button id="bili-logout-btn" class="bili-btn" style="background:#d94a4a;color:#fff;">退出登录</button>
                <button id="bili-login-close" class="bili-btn">关闭</button>
            </div>
        `;
        document.getElementById('bili-login-close').addEventListener('click', closeLoginModal);
        document.getElementById('bili-logout-btn').addEventListener('click', async () => {
            await fetch(`${API_BASE}/login/logout`, { method: 'POST', headers: getRequestHeaders() });
            getSettings().sessdata = '';
            saveSettingsDebounced();
            state.user = { isLogin: false, uname: '', face: '' };
            updateLoginButtonUI();
            closeLoginModal();
            if (typeof toastr !== 'undefined') toastr.info('已退出 B 站登录');
        });
        return;
    }

    modal.innerHTML = '<div style="font-size:14px;">正在生成 B 站登录二维码...</div>';
    try {
        const resp = await fetch(`${API_BASE}/login/qrcode`);
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data?.error || '生成失败');

        const svgHtml = renderQrSvg(data.url, 168);
        modal.innerHTML = `
            <div style="font-size:15px;font-weight:700;">B 站扫码登录</div>
            <div style="font-size:12px;opacity:0.78;margin-top:4px;">请使用哔哩哔哩 App 扫描下方二维码</div>
            <div class="bili-qr-box">${svgHtml}</div>
            <div id="bili-qr-status" style="font-size:12.5px;color:#ff9db9;margin-bottom:10px;">等待扫码...</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;">
                <button id="bili-copy-qr-url" class="bili-btn">复制登录链接</button>
                <button id="bili-login-close" class="bili-btn">取消</button>
            </div>
        `;
        document.getElementById('bili-login-close').addEventListener('click', closeLoginModal);
        document.getElementById('bili-copy-qr-url').addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(data.url);
                if (typeof toastr !== 'undefined') toastr.success('登录链接已复制');
            } catch {
                prompt('请复制下方链接：', data.url);
            }
        });

        state.qrTimer = setInterval(async () => {
            try {
                const pResp = await fetch(`${API_BASE}/login/poll?qrcode_key=${encodeURIComponent(data.qrcode_key)}`);
                const pData = await pResp.json();
                const statusEl = document.getElementById('bili-qr-status');
                if (!statusEl) return;

                if (pData.status === 'scanned') {
                    statusEl.textContent = '已扫码，请在手机上点击确认登录...';
                } else if (pData.status === 'expired') {
                    statusEl.textContent = '二维码已过期，请关闭重试';
                    clearInterval(state.qrTimer);
                    state.qrTimer = null;
                } else if (pData.status === 'success') {
                    clearInterval(state.qrTimer);
                    state.qrTimer = null;
                    if (pData.sessdata) {
                        getSettings().sessdata = pData.sessdata;
                        saveSettingsDebounced();
                    }
                    await refreshLoginStatus();
                    closeLoginModal();
                    if (typeof toastr !== 'undefined') toastr.success('B 站登录成功！');
                    if (state.currentVideo) loadComments(state.currentVideo.aid, true);
                }
            } catch {
                // ignore
            }
        }, 2000);
    } catch (err) {
        modal.innerHTML = `
            <div style="font-size:13px;margin-bottom:12px;">二维码生成失败：${escapeHtml(err.message)}</div>
            <button id="bili-login-close" class="bili-btn">关闭</button>
        `;
        document.getElementById('bili-login-close').addEventListener('click', closeLoginModal);
    }
}

function buildSettingsUI() {
    const container = document.getElementById('extensions_settings2');
    if (!container || document.getElementById('bili-settings-drawer')) return;

    const settings = getSettings();
    const html = `
        <div id="bili-settings-drawer" class="extension_container">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>Bilibili 刷视频</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <label class="checkbox_label" for="bili-setting-fab">
                        <input id="bili-setting-fab" type="checkbox" ${settings.showFab ? 'checked' : ''} />
                        <span>显示右下角悬浮“B站”按钮</span>
                    </label>
                    <div style="margin-top:8px;">
                        <label for="bili-setting-default-size" style="font-size:12px;opacity:0.85;">默认打开模式：</label>
                        <select id="bili-setting-default-size" class="text_pole">
                            <option value="half" ${settings.defaultSize === 'half' ? 'selected' : ''}>小窗模式（电脑侧边小手机 / 手机半屏）</option>
                            <option value="full" ${settings.defaultSize === 'full' ? 'selected' : ''}>全屏模式</option>
                        </select>
                    </div>
                    <div style="margin-top:8px;">
                        <label for="bili-setting-sessdata" style="font-size:12px;opacity:0.85;">
                            SESSDATA Cookie（推荐直接在面板点右上角头像扫码登录）：
                        </label>
                        <input id="bili-setting-sessdata" class="text_pole" type="password" placeholder="留空或粘贴 SESSDATA" value="${escapeHtml(settings.sessdata)}" />
                    </div>
                    <div style="margin-top:8px;display:flex;gap:8px;">
                        <button id="bili-setting-save" class="menu_button">保存并应用</button>
                        <button id="bili-setting-open" class="menu_button">打开 B 站面板</button>
                    </div>
                </div>
            </div>
        </div>
    `;
    container.insertAdjacentHTML('beforeend', html);

    document.getElementById('bili-setting-fab').addEventListener('change', (e) => {
        getSettings().showFab = e.target.checked;
        saveSettingsDebounced();
        applyFabVisibility();
    });

    document.getElementById('bili-setting-default-size').addEventListener('change', (e) => {
        getSettings().defaultSize = e.target.value;
        saveSettingsDebounced();
    });

    document.getElementById('bili-setting-save').addEventListener('click', async () => {
        getSettings().sessdata = document.getElementById('bili-setting-sessdata').value.trim();
        saveSettingsDebounced();
        await syncSessdataToServer();
        await refreshLoginStatus();
        if (typeof toastr !== 'undefined') toastr.success('Bilibili 设置已保存');
    });

    document.getElementById('bili-setting-open').addEventListener('click', () => openDrawer(getSettings().defaultSize));
}

jQuery(() => {
    buildUI();
    buildSettingsUI();
});
