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
    openTopPx: 52,
    openLeftPx: '',
    fabLeftPx: '',
    fabTopPx: '',
    topbarCollapsed: false,
    scrollTitle: true,
    spinDisc: true,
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
    topbarCollapsed: false,
    bottomCompact: false,
    prevHalfHeight: '',
    halfTopPx: 52,
    halfLeftPx: null,
    shouldBePlaying: false,
    keepAliveCtx: null,
    currentVideo: null,
    currentStreamHasVideo: true,
    playHistory: [],
    favFolders: [],
    favMediaId: 0,
    historyCursor: { max: 0, view_at: 0 },
    sleepEndAt: 0,
    sleepTimerId: null,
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
    if (s.openTopPx === undefined || s.openTopPx === null) s.openTopPx = 52;
    if (s.openLeftPx === undefined || s.openLeftPx === null) s.openLeftPx = '';
    if (s.fabLeftPx === undefined || s.fabLeftPx === null) s.fabLeftPx = '';
    if (s.fabTopPx === undefined || s.fabTopPx === null) s.fabTopPx = '';
    if (typeof s.topbarCollapsed !== 'boolean') s.topbarCollapsed = false;
    if (typeof s.scrollTitle !== 'boolean') s.scrollTitle = true;
    if (typeof s.spinDisc !== 'boolean') s.spinDisc = true;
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

function proxyImg(url, variant = 'thumb') {
    if (!url) return '';
    let target = String(url).trim();
    if (target.startsWith('//')) target = `https:${target}`;
    // Request Bilibili CDN WebP thumbnails/avatars instead of full-res originals
    if (
        variant &&
        target.includes('.hdslb.com/') &&
        !target.includes('@') &&
        !/\.gif(\?|$)/i.test(target) &&
        /\.(jpe?g|png|webp)(\?|$)/i.test(target)
    ) {
        const suffix = variant === 'avatar' ? '@96w_96h_1c.webp' : '@480w_270h_1c.webp';
        const qIdx = target.indexOf('?');
        target = qIdx === -1 ? `${target}${suffix}` : `${target.slice(0, qIdx)}${suffix}${target.slice(qIdx)}`;
    }
    return `${API_BASE}/img?url=${encodeURIComponent(target)}`;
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
        btn.innerHTML = `<img src="${proxyImg(state.user.face, 'avatar')}" alt="" />`;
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
    fab.title = '点击打开 B站，长按可拖动位置';
    fab.innerHTML = '<span style="font-size:15px;font-weight:800;letter-spacing:-0.5px;">B站</span>';
    document.body.appendChild(fab);

    const miniBar = document.createElement('div');
    miniBar.id = 'bili-mini-bar';
    miniBar.innerHTML = `
        <div id="bili-mini-drag" class="bili-mini-drag">
            <img id="bili-mini-cover" class="bili-mini-cover" alt="" title="点击收起/展开圆形悬浮球" />
            <div id="bili-mini-info" class="bili-mini-info" title="点击展开面板">
                <div id="bili-mini-title" class="bili-title-wrap bili-mini-title"><span class="bili-title-inner">Bilibili 后台播放中</span></div>
                <div id="bili-mini-sub" class="bili-mini-sub"></div>
            </div>
        </div>
        <div class="bili-mini-controls">
            <button id="bili-mini-play" class="bili-icon-btn"><i class="fa-solid fa-pause"></i></button>
            <button id="bili-mini-next" class="bili-icon-btn"><i class="fa-solid fa-forward-step"></i></button>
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
                <button class="bili-tab active" data-mode="rcmd">推荐</button>
                <button class="bili-tab" data-mode="popular">热门</button>
                <button class="bili-tab" data-mode="ranking">排行</button>
                <button class="bili-tab" data-mode="bangumi">番剧</button>
                <button class="bili-tab" data-mode="live">直播</button>
                <button class="bili-tab" data-mode="fav">收藏</button>
                <button class="bili-tab" data-mode="toview">稍后再看</button>
                <button class="bili-tab" data-mode="history">历史</button>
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
                <div id="bili-player-header-title" class="bili-title-wrap" style="font-weight:600;font-size:13px;"><span class="bili-title-inner">视频播放</span></div>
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
                        <div id="bili-audio-title" class="bili-audio-title" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">仅音频播放中</div>
                        <div class="bili-audio-progress-row">
                            <input id="bili-audio-seek" type="range" min="0" max="100" value="0" step="0.1" />
                            <span id="bili-audio-time">0:00 / 0:00</span>
                        </div>
                    </div>
                    <button id="bili-audio-play-btn" class="bili-icon-btn"><i class="fa-solid fa-pause"></i></button>
                    <button id="bili-audio-next-btn" class="bili-icon-btn" title="下一个"><i class="fa-solid fa-forward-step"></i></button>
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
                    <button class="bili-subtab" data-subtab="info">简介 / 选集 / 相关</button>
                </div>
            </div>

            <div id="bili-player-body" class="bili-player-body">
                <div id="bili-comments-panel" class="bili-video-details"></div>
                <div id="bili-video-details" class="bili-video-details" style="display:none;"></div>
            </div>
        </div>

        <div id="bili-resize-handle" class="bili-drag-handle">
            <div class="bili-drag-pill"></div>
        </div>
        <div id="bili-corner-resize"></div>
        <div id="bili-corner-move"></div>

        <div id="bili-login-modal"></div>
    `;
    document.body.appendChild(overlay);

    bindEvents();
    applyFabVisibility();
    syncToggleButtons();
    setTopbarCollapsed(getSettings().topbarCollapsed, false);
}

function setCommentsExpanded(expanded) {
    state.commentsExpanded = Boolean(expanded);
    const box = document.getElementById('bili-video-box');
    if (box) box.classList.toggle('bili-video-collapsed', state.commentsExpanded);
}

function setTopbarCollapsed(collapsed, persist = true) {
    state.topbarCollapsed = Boolean(collapsed);
    document.getElementById('bili-player-topbar')?.classList.toggle('bili-topbar-collapsed', state.topbarCollapsed);
    if (persist) {
        getSettings().topbarCollapsed = state.topbarCollapsed;
        saveSettingsDebounced();
    }
}

function setBottomCompact(compact) {
    state.bottomCompact = Boolean(compact);
    document.getElementById('bili-resize-handle')?.classList.toggle('bili-resize-collapsed', state.bottomCompact);
}

function setMarqueeTitle(el, text) {
    if (!el) return;
    let inner = el.querySelector('.bili-title-inner');
    if (!inner) {
        inner = document.createElement('span');
        inner.className = 'bili-title-inner';
        el.innerHTML = '';
        el.appendChild(inner);
    }
    inner.textContent = text || '';
    el.classList.remove('bili-marquee-on');
    if (!getSettings().scrollTitle) return;
    requestAnimationFrame(() => {
        const diff = inner.scrollWidth - el.clientWidth;
        if (diff > 6) {
            el.style.setProperty('--bili-marquee-dist', `-${diff + 12}px`);
            el.classList.add('bili-marquee-on');
        }
    });
}

function refreshTitleMarquee() {
    const title = state.currentVideo?.title || '视频播放';
    setMarqueeTitle(document.getElementById('bili-player-header-title'), title);
    if (state.viewSize === 'mini') {
        setMarqueeTitle(document.getElementById('bili-mini-title'), title);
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

    setupFabDrag();
    setupMiniBarDrag();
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
    document.getElementById('bili-audio-next-btn').addEventListener('click', () => playNextInQueue());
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

    // Only auto-expand comments on downward scroll when video is PAUSED; pull down at top restores video
    playerBody.addEventListener('scroll', () => {
        if (videoEl.paused && !state.commentsExpanded && playerBody.scrollTop > 42) {
            setCommentsExpanded(true);
        }
    });

    let pbStartX = 0;
    let pbStartY = 0;
    let pbTrack = false;
    playerBody.addEventListener('pointerdown', (e) => {
        pbTrack = true;
        pbStartX = e.clientX;
        pbStartY = e.clientY;
    });
    playerBody.addEventListener('pointermove', (e) => {
        if (!pbTrack) return;
        const dx = e.clientX - pbStartX;
        const dy = e.clientY - pbStartY;
        if (dx > 52 && Math.abs(dx) > Math.abs(dy) * 1.4) {
            pbTrack = false;
            backToFeed();
            return;
        }
        if (state.commentsExpanded && playerBody.scrollTop <= 2 && dy > 26 && Math.abs(dy) > Math.abs(dx) * 1.2) {
            pbTrack = false;
            setCommentsExpanded(false);
        }
    });
    const stopPbTrack = () => { pbTrack = false; };
    playerBody.addEventListener('pointerup', stopPbTrack);
    playerBody.addEventListener('pointercancel', stopPbTrack);

    // Video area 4-way swipe gestures (ignore bottom 46px native video control bar)
    const videoBox = document.getElementById('bili-video-box');
    let vx = 0;
    let vy = 0;
    let vTracking = false;
    videoBox.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button, input')) return;
        const rect = videoBox.getBoundingClientRect();
        if (!getSettings().audioOnly && e.clientY > rect.bottom - 46) return;
        vTracking = true;
        vx = e.clientX;
        vy = e.clientY;
    });
    videoBox.addEventListener('pointermove', (e) => {
        if (!vTracking) return;
        const dx = e.clientX - vx;
        const dy = e.clientY - vy;
        if (Math.abs(dy) > 30 && Math.abs(dy) > Math.abs(dx) * 1.25) {
            vTracking = false;
            if (dy < 0) {
                if (state.topbarCollapsed && state.bottomCompact) {
                    // 2nd swipe up when already collapsed: minimize to mini bar (边聊边听)
                    minimizeToMiniBar();
                    return;
                }
                // 1st swipe up: collapse both top titlebar and bottom dropdown/controls in one step
                if (!state.topbarCollapsed) {
                    setTopbarCollapsed(true);
                }
                if (!state.bottomCompact) {
                    state.prevHalfHeight = overlay.style.getPropertyValue('--bili-half-height') || '';
                    const boxH = videoBox.offsetHeight || 200;
                    const tightH = boxH + 4;
                    if (state.viewSize !== 'half') applySizeMode('half');
                    overlay.style.setProperty('--bili-half-height', `${Math.round(tightH)}px`);
                    setBottomCompact(true);
                    clampOverlayToViewport();
                }
            } else {
                // Swipe down: expand both bottom dropdown/controls and top titlebar in one step
                if (state.bottomCompact) {
                    setBottomCompact(false);
                    if (state.prevHalfHeight) {
                        overlay.style.setProperty('--bili-half-height', state.prevHalfHeight);
                    } else {
                        overlay.style.removeProperty('--bili-half-height');
                    }
                    clampOverlayToViewport();
                }
                if (state.topbarCollapsed) {
                    setTopbarCollapsed(false);
                }
            }
        } else if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.35) {
            vTracking = false;
            if (dx < 0) backToFeed();
            else playPrevInHistory();
        }
    });
    const stopVTrack = () => { vTracking = false; };
    videoBox.addEventListener('pointerup', stopVTrack);
    videoBox.addEventListener('pointercancel', stopVTrack);

    // Swipe up/down on the middle area (controls strip + subtabs) to shrink/restore video (works even starting on buttons)
    [document.querySelector('.bili-controls-strip'), document.querySelector('.bili-subtabs')].forEach((bar) => {
        if (!bar) return;
        let sx = 0;
        let sy = 0;
        let tracking = false;
        let swiped = false;
        bar.addEventListener('pointerdown', (e) => {
            tracking = true;
            swiped = false;
            sx = e.clientX;
            sy = e.clientY;
        });
        bar.addEventListener('pointermove', (e) => {
            if (!tracking) return;
            const dx = e.clientX - sx;
            const dy = e.clientY - sy;
            if (Math.abs(dx) > 52 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                tracking = false;
                swiped = true;
                backToFeed();
                return;
            }
            if (Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx) * 1.2) {
                tracking = false;
                swiped = true;
                if (dy < 0) setCommentsExpanded(true);
                else setCommentsExpanded(false);
            }
        });
        bar.addEventListener('click', (e) => {
            if (swiped) {
                e.stopPropagation();
                e.preventDefault();
                swiped = false;
            }
        }, true);
        const stopTrack = () => { tracking = false; };
        bar.addEventListener('pointerup', stopTrack);
        bar.addEventListener('pointercancel', stopTrack);
    });

    // Desktop drag-to-scroll on top tabs bar (since scrollbar is hidden)
    const tabsBar = overlay.querySelector('.bili-tabs');
    if (tabsBar) {
        let tDown = false;
        let tMoved = false;
        let tStartX = 0;
        let tScrollLeft = 0;
        tabsBar.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'touch') return;
            tDown = true;
            tMoved = false;
            tStartX = e.clientX;
            tScrollLeft = tabsBar.scrollLeft;
        });
        tabsBar.addEventListener('pointermove', (e) => {
            if (!tDown) return;
            const dx = e.clientX - tStartX;
            if (Math.abs(dx) > 4) tMoved = true;
            if (tMoved) tabsBar.scrollLeft = tScrollLeft - dx;
        });
        tabsBar.addEventListener('click', (e) => {
            if (tMoved) {
                e.stopPropagation();
                e.preventDefault();
                tMoved = false;
            }
        }, true);
        const tUp = () => { tDown = false; };
        tabsBar.addEventListener('pointerup', tUp);
        tabsBar.addEventListener('pointercancel', tUp);
    }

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
        // If full video stream is already loaded, keep it without re-fetching when toggling back and forth.
        // Only fetch full video stream if we initially started in pure audio-only mode (&audio=1) and user turns audioOnly off.
        if (!s.audioOnly && !state.currentStreamHasVideo && state.currentVideo && !state.currentVideo.isLive && state.currentVideo.streamUrl) {
            const curTime = videoEl.currentTime || 0;
            const wasPlaying = !videoEl.paused;
            state.currentStreamHasVideo = true;
            videoEl.src = state.currentVideo.streamUrl;
            videoEl.load();
            videoEl.addEventListener('loadedmetadata', () => {
                if (curTime > 0) videoEl.currentTime = curTime;
                if (wasPlaying) videoEl.play().catch(() => {});
            }, { once: true });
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

    // Drag feed header or player title bar to move window; swipe up on player title bar collapses it
    [document.getElementById('bili-feed-header'), document.getElementById('bili-player-topbar')].forEach((bar) => {
        if (!bar) return;
        const isPlayerBar = bar.id === 'bili-player-topbar';
        let dragWinActive = false;
        let startX = 0;
        let startY = 0;
        let startTop = 0;
        let startLeft = 0;
        bar.addEventListener('pointerdown', (e) => {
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
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            // Quick upward swipe on player title bar when in full mode (or >28px) collapses title bar
            if (isPlayerBar && state.viewSize === 'full' && dy < -24 && Math.abs(dy) > Math.abs(dx) * 1.3) {
                dragWinActive = false;
                setTopbarCollapsed(true);
                return;
            }
            if (state.viewSize !== 'half') return;
            const maxTop = Math.max(40, window.innerHeight - overlay.offsetHeight - 8);
            const nextTop = Math.min(maxTop, Math.max(0, startTop + dy));
            state.halfTopPx = nextTop;
            overlay.style.setProperty('--bili-half-top', `${Math.round(nextTop)}px`);

            const maxLeft = Math.max(0, window.innerWidth - overlay.offsetWidth);
            if (maxLeft > 4) {
                const nextLeft = Math.min(maxLeft, Math.max(0, startLeft + dx));
                state.halfLeftPx = nextLeft;
                overlay.style.setProperty('--bili-half-left', `${Math.round(nextLeft)}px`);
                overlay.style.setProperty('--bili-half-right', 'auto');
            }
        });
        const endWinDrag = (e) => {
            if (isPlayerBar && dragWinActive && state.viewSize === 'half') {
                const dy = e.clientY - startY;
                if (dy < -24 && startTop <= 8) {
                    setTopbarCollapsed(true);
                }
            }
            dragWinActive = false;
        };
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

    // Bottom-left corner resize handle (width + height)
    const cornerHandle = document.getElementById('bili-corner-resize');
    let dragCornerActive = false;
    let cStartX = 0;
    let cStartY = 0;
    let cStartW = 0;
    let cStartH = 0;
    let cStartRight = 0;
    cornerHandle.addEventListener('pointerdown', (e) => {
        dragCornerActive = true;
        const rect = overlay.getBoundingClientRect();
        cStartX = e.clientX;
        cStartY = e.clientY;
        cStartW = rect.width;
        cStartH = rect.height;
        cStartRight = rect.right;
        cornerHandle.setPointerCapture(e.pointerId);
    });
    cornerHandle.addEventListener('pointermove', (e) => {
        if (!dragCornerActive) return;
        const dx = e.clientX - cStartX;
        const maxW = Math.max(220, cStartRight - 4);
        const nextW = Math.min(maxW, Math.max(220, cStartW - dx));
        const nextLeft = Math.max(0, cStartRight - nextW);
        const maxH = Math.max(140, window.innerHeight - state.halfTopPx - 8);
        const nextH = Math.min(maxH, Math.max(140, cStartH + (e.clientY - cStartY)));

        state.halfLeftPx = nextLeft;
        overlay.style.setProperty('--bili-half-left', `${Math.round(nextLeft)}px`);
        overlay.style.setProperty('--bili-half-right', 'auto');
        overlay.style.setProperty('--bili-half-width', `${Math.round(nextW)}px`);
        overlay.style.setProperty('--bili-half-height', `${Math.round(nextH)}px`);
    });
    const endCornerDrag = () => { dragCornerActive = false; };
    cornerHandle.addEventListener('pointerup', endCornerDrag);
    cornerHandle.addEventListener('pointercancel', endCornerDrag);

    // Bottom-right corner move handle (move entire floating window)
    const moveHandle = document.getElementById('bili-corner-move');
    let dragMoveActive = false;
    let mStartX = 0;
    let mStartY = 0;
    let mStartTop = 0;
    let mStartLeft = 0;
    moveHandle.addEventListener('pointerdown', (e) => {
        dragMoveActive = true;
        const rect = overlay.getBoundingClientRect();
        mStartX = e.clientX;
        mStartY = e.clientY;
        mStartTop = rect.top;
        mStartLeft = rect.left;
        moveHandle.setPointerCapture(e.pointerId);
    });
    moveHandle.addEventListener('pointermove', (e) => {
        if (!dragMoveActive) return;
        const maxTop = Math.max(40, window.innerHeight - overlay.offsetHeight - 8);
        const nextTop = Math.min(maxTop, Math.max(0, mStartTop + (e.clientY - mStartY)));
        state.halfTopPx = nextTop;
        overlay.style.setProperty('--bili-half-top', `${Math.round(nextTop)}px`);

        const maxLeft = Math.max(0, window.innerWidth - overlay.offsetWidth);
        if (maxLeft > 4) {
            const nextLeft = Math.min(maxLeft, Math.max(0, mStartLeft + (e.clientX - mStartX)));
            state.halfLeftPx = nextLeft;
            overlay.style.setProperty('--bili-half-left', `${Math.round(nextLeft)}px`);
            overlay.style.setProperty('--bili-half-right', 'auto');
        }
    });
    const endMoveDrag = () => { dragMoveActive = false; };
    moveHandle.addEventListener('pointerup', endMoveDrag);
    moveHandle.addEventListener('pointercancel', endMoveDrag);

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

function applyFabPosition() {
    const fab = document.getElementById('bili-fab');
    if (!fab) return;
    const s = getSettings();
    const leftVal = Number(s.fabLeftPx);
    const topVal = Number(s.fabTopPx);
    if (Number.isFinite(leftVal) && s.fabLeftPx !== '' && Number.isFinite(topVal) && s.fabTopPx !== '') {
        const w = fab.offsetWidth || 44;
        const h = fab.offsetHeight || 44;
        const maxLeft = Math.max(4, window.innerWidth - w - 4);
        const maxTop = Math.max(4, window.innerHeight - h - 4);
        fab.style.left = `${Math.round(Math.min(maxLeft, Math.max(4, leftVal)))}px`;
        fab.style.top = `${Math.round(Math.min(maxTop, Math.max(4, topVal)))}px`;
        fab.style.right = 'auto';
        fab.style.bottom = 'auto';
    }
}

function setupFabDrag() {
    const fab = document.getElementById('bili-fab');
    if (!fab) return;
    applyFabPosition();

    let active = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    fab.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        active = true;
        moved = false;
        const rect = fab.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        origLeft = rect.left;
        origTop = rect.top;
        fab.classList.add('bili-dragging');
        fab.setPointerCapture(e.pointerId);
    });

    fab.addEventListener('pointermove', (e) => {
        if (!active) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (Math.abs(dx) > 5 || Math.abs(dy) > 5) moved = true;
        if (!moved) return;
        const maxLeft = Math.max(4, window.innerWidth - (fab.offsetWidth || 44) - 4);
        const maxTop = Math.max(4, window.innerHeight - (fab.offsetHeight || 44) - 4);
        const nextLeft = Math.min(maxLeft, Math.max(4, origLeft + dx));
        const nextTop = Math.min(maxTop, Math.max(4, origTop + dy));
        fab.style.left = `${Math.round(nextLeft)}px`;
        fab.style.top = `${Math.round(nextTop)}px`;
        fab.style.right = 'auto';
        fab.style.bottom = 'auto';
    });

    const onUp = () => {
        if (!active) return;
        active = false;
        fab.classList.remove('bili-dragging');
        if (moved) {
            const rect = fab.getBoundingClientRect();
            const s = getSettings();
            s.fabLeftPx = Math.round(rect.left);
            s.fabTopPx = Math.round(rect.top);
            saveSettingsDebounced();
        } else {
            openDrawer(getSettings().defaultSize);
        }
    };

    fab.addEventListener('pointerup', onUp);
    fab.addEventListener('pointercancel', () => {
        active = false;
        fab.classList.remove('bili-dragging');
    });
    window.addEventListener('resize', applyFabPosition);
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

    const onUp = (e) => {
        if (active && !moved) {
            const clickedCover = e.target.closest('#bili-mini-cover');
            if (state.miniOrb || clickedCover) {
                state.miniOrb = !state.miniOrb;
                miniBar.classList.toggle('bili-orb', state.miniOrb);
            } else {
                openDrawer(state.viewSize === 'full' ? 'full' : 'half');
            }
        }
        active = false;
    };
    dragZone.addEventListener('pointerup', onUp);
    dragZone.addEventListener('pointercancel', () => { active = false; });
}

function clearSleepTimer() {
    if (state.sleepTimerId) {
        clearInterval(state.sleepTimerId);
        state.sleepTimerId = null;
    }
    state.sleepEndAt = 0;
    const label = document.getElementById('bili-setting-sleep-status');
    if (label) label.textContent = '';
    const sel = document.getElementById('bili-setting-sleep');
    if (sel) sel.value = '0';
}

function setSleepTimerMinutes(mins) {
    const mVal = Number(mins) || 0;
    if (mVal <= 0) {
        clearSleepTimer();
        return;
    }
    if (state.sleepTimerId) clearInterval(state.sleepTimerId);
    state.sleepEndAt = Date.now() + mVal * 60 * 1000;

    const tick = () => {
        const remSec = Math.max(0, Math.ceil((state.sleepEndAt - Date.now()) / 1000));
        const label = document.getElementById('bili-setting-sleep-status');
        if (remSec <= 0) {
            const videoEl = document.getElementById('bili-video-el');
            if (videoEl) videoEl.pause();
            clearSleepTimer();
            if (typeof toastr !== 'undefined') toastr.info('定时关闭时间到，已暂停播放');
            return;
        }
        const m = Math.floor(remSec / 60);
        const s = remSec % 60;
        if (label) label.textContent = `剩余 ${m}:${String(s).padStart(2, '0')}`;
    };
    tick();
    state.sleepTimerId = setInterval(tick, 1000);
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
    refreshTitleMarquee();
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
    const cover = document.getElementById('bili-mini-cover');
    if (!videoEl || !btn) return;
    const isPlaying = !videoEl.paused && Boolean(state.currentVideo);
    btn.innerHTML = videoEl.paused
        ? '<i class="fa-solid fa-play"></i>'
        : '<i class="fa-solid fa-pause"></i>';
    if (cover) {
        cover.classList.toggle('bili-spinning', getSettings().spinDisc && Boolean(state.currentVideo));
        cover.classList.toggle('bili-spin-paused', !isPlaying);
    }
}

function clampOverlayToViewport() {
    const overlay = document.getElementById('bili-overlay');
    if (!overlay || !overlay.classList.contains('bili-open') || state.viewSize !== 'half') return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // On mobile, ensure width never overflows viewport and reset off-screen desktop left/width
    if (!isDesktop()) {
        const curW = overlay.offsetWidth || vw;
        if (curW > vw) {
            overlay.style.setProperty('--bili-half-width', `${vw}px`);
        }
        const effectiveW = Math.min(curW, vw);
        if (effectiveW >= vw - 2) {
            state.halfLeftPx = null;
            overlay.style.setProperty('--bili-half-left', '0px');
            overlay.style.setProperty('--bili-half-right', 'auto');
        } else if (state.halfLeftPx !== null) {
            const maxLeft = Math.max(0, vw - effectiveW);
            state.halfLeftPx = Math.min(maxLeft, Math.max(0, state.halfLeftPx));
            overlay.style.setProperty('--bili-half-left', `${Math.round(state.halfLeftPx)}px`);
            overlay.style.setProperty('--bili-half-right', 'auto');
        }
    } else if (state.halfLeftPx !== null) {
        const maxLeft = Math.max(0, vw - (overlay.offsetWidth || 300));
        state.halfLeftPx = Math.min(maxLeft, Math.max(0, state.halfLeftPx));
        overlay.style.setProperty('--bili-half-left', `${Math.round(state.halfLeftPx)}px`);
        overlay.style.setProperty('--bili-half-right', 'auto');
    }

    const curH = overlay.offsetHeight || Math.round(vh * 0.48);
    if (curH > vh - 12) {
        overlay.style.setProperty('--bili-half-height', `${Math.max(140, vh - 16)}px`);
    }
    const maxTop = Math.max(0, vh - Math.min(curH, vh - 12) - 8);
    state.halfTopPx = Math.min(maxTop, Math.max(0, state.halfTopPx));
    overlay.style.setProperty('--bili-half-top', `${Math.round(state.halfTopPx)}px`);
}

function clampMiniBarToViewport() {
    const miniBar = document.getElementById('bili-mini-bar');
    if (!miniBar || !miniBar.classList.contains('bili-open')) return;
    if (!miniBar.style.left && !miniBar.style.top) return;
    const maxLeft = Math.max(4, window.innerWidth - (miniBar.offsetWidth || 48) - 4);
    const maxTop = Math.max(4, window.innerHeight - (miniBar.offsetHeight || 48) - 4);
    const curLeft = parseFloat(miniBar.style.left);
    const curTop = parseFloat(miniBar.style.top);
    if (Number.isFinite(curLeft)) {
        miniBar.style.left = `${Math.round(Math.min(maxLeft, Math.max(4, curLeft)))}px`;
    }
    if (Number.isFinite(curTop)) {
        miniBar.style.top = `${Math.round(Math.min(maxTop, Math.max(4, curTop)))}px`;
    }
}

window.addEventListener('resize', () => {
    clampOverlayToViewport();
    clampMiniBarToViewport();
});

function applySizeMode(mode) {
    const overlay = document.getElementById('bili-overlay');
    const miniBar = document.getElementById('bili-mini-bar');
    state.viewSize = mode;

    if (mode === 'mini') {
        overlay.classList.remove('bili-open');
        miniBar.classList.add('bili-open');
        miniBar.classList.toggle('bili-orb', state.miniOrb);
        clampMiniBarToViewport();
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
            clampOverlayToViewport();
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
        setMarqueeTitle(titleEl, v.title);
        subEl.textContent = `UP: ${v.owner?.name || ''}`;
        coverEl.src = proxyImg(v.pic);
    } else {
        setMarqueeTitle(titleEl, 'Bilibili');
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
    const s = getSettings();
    const topNum = Number(s.openTopPx);
    state.halfTopPx = Number.isFinite(topNum) ? Math.max(0, topNum) : 52;
    const hasLeft = String(s.openLeftPx ?? '').trim() !== '' && Number.isFinite(Number(s.openLeftPx));
    state.halfLeftPx = hasLeft ? Math.max(0, Number(s.openLeftPx)) : null;

    applySizeMode(preferredSize === 'full' ? 'full' : 'half');
    if (state.viewSize === 'half') {
        const overlay = document.getElementById('bili-overlay');
        if (state.halfLeftPx === null) {
            overlay.style.removeProperty('--bili-half-left');
            overlay.style.removeProperty('--bili-half-right');
        }
        clampOverlayToViewport();
    }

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
        state.historyCursor = { max: 0, view_at: 0 };
        document.getElementById('bili-feed-content').innerHTML = '<div class="bili-status">加载中...</div>';
    }

    try {
        if (state.mode === 'fav') {
            if (reset || state.favFolders.length === 0) {
                const fData = await fetchJsonSafe(`${API_BASE}/fav/folders`);
                state.favFolders = fData.folders || [];
                if (!state.favMediaId || !state.favFolders.some((f) => f.id === state.favMediaId)) {
                    state.favMediaId = state.favFolders[0]?.id || 0;
                }
            }
            if (!state.favMediaId) {
                document.getElementById('bili-feed-content').innerHTML = '<div class="bili-status">暂无收藏夹</div>';
                return [];
            }
            const data = await fetchJsonSafe(`${API_BASE}/fav/list?media_id=${state.favMediaId}&page=${state.page}`);
            const newItems = Array.isArray(data.items) ? data.items : [];
            state.items = reset ? newItems : [...state.items, ...newItems];
            renderFeed(Boolean(data.hasMore));
            return newItems;
        }

        if (state.mode === 'toview') {
            const data = await fetchJsonSafe(`${API_BASE}/toview`);
            state.items = Array.isArray(data.items) ? data.items : [];
            renderFeed(false);
            return state.items;
        }

        if (state.mode === 'history') {
            const { max, view_at } = state.historyCursor;
            const data = await fetchJsonSafe(`${API_BASE}/history?max=${max}&view_at=${view_at}`);
            const newItems = Array.isArray(data.items) ? data.items : [];
            if (data.cursor) state.historyCursor = data.cursor;
            state.items = reset ? newItems : [...state.items, ...newItems];
            renderFeed(newItems.length > 0);
            return newItems;
        }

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
    const favBarHtml = state.mode === 'fav' && state.favFolders.length > 0
        ? `<div class="bili-fav-folders">
            ${state.favFolders.map((f) => `
                <button class="bili-pill-btn ${f.id === state.favMediaId ? 'active' : ''}" data-fid="${f.id}">
                    ${escapeHtml(f.title)} (${f.count})
                </button>
            `).join('')}
           </div>`
        : '';

    if (state.items.length === 0) {
        container.innerHTML = `${favBarHtml}<div class="bili-status">暂无内容</div>`;
        container.querySelectorAll('[data-fid]').forEach((btn) => {
            btn.addEventListener('click', () => {
                state.favMediaId = Number(btn.dataset.fid);
                loadFeed(true);
            });
        });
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
                : item.itemType === 'history' && !(Number(item.play) > 0)
                    ? escapeHtml(item.progressText || '历史')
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
        ${favBarHtml}
        <div class="bili-grid">${cardsHtml}</div>
        ${hasMore ? '<div class="bili-load-more-wrap"><button id="bili-load-more" class="bili-btn">加载更多</button></div>' : ''}
    `;

    container.querySelectorAll('[data-fid]').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.favMediaId = Number(btn.dataset.fid);
            loadFeed(true);
        });
    });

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

async function playPrevInHistory() {
    if (state.playHistory.length > 0) {
        const prev = state.playHistory.pop();
        if (prev?.bvid) {
            await openVideo(prev.bvid, prev.cid || null, true);
            return;
        }
    }
    backToFeed();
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

async function openVideo(bvid, cid = null, fromHistory = false) {
    destroyHls();
    stopLiveDanmaku();
    clearDanmakuLayer();
    if (!fromHistory && state.currentVideo?.bvid && state.currentVideo.bvid !== bvid && !state.currentVideo.isBangumi && !state.currentVideo.isLive) {
        state.playHistory.push({ bvid: state.currentVideo.bvid, cid: state.currentVideo.cid });
        if (state.playHistory.length > 30) state.playHistory.shift();
    }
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
        const startAudioOnly = getSettings().audioOnly;
        const q = cid ? `bvid=${encodeURIComponent(bvid)}&cid=${cid}` : `bvid=${encodeURIComponent(bvid)}`;
        const data = await fetchJsonSafe(`${API_BASE}/video?${q}${startAudioOnly ? '&audio=1' : ''}`);

        const v = data.video;
        state.currentVideo = v;
        state.comments = { oid: 0, page: 1, sort: state.comments.sort, total: 0, list: [], loading: false };
        document.getElementById('bili-comments-tab-btn').textContent = '评论';

        setMarqueeTitle(document.getElementById('bili-player-header-title'), v.title);
        videoEl.poster = proxyImg(v.pic);
        state.currentStreamHasVideo = !startAudioOnly;
        videoEl.src = startAudioOnly ? `${v.streamUrl}&audio=1` : v.streamUrl;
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
            <div id="bili-related-wrap"></div>
        `;

        detailsEl.querySelectorAll('.bili-page-chip').forEach((chip) => {
            chip.addEventListener('click', () => openVideo(v.bvid, Number(chip.dataset.cid)));
        });

        loadComments(v.aid, true);
        loadVideoDanmaku(v.cid);
        loadRelatedVideos(v.bvid);
    } catch (err) {
        commentsEl.innerHTML = `<div class="bili-status">视频加载失败：${escapeHtml(err.message)}</div>`;
    }
}

async function loadRelatedVideos(bvid) {
    const wrap = document.getElementById('bili-related-wrap');
    if (!wrap || !bvid) return;
    try {
        const data = await fetchJsonSafe(`${API_BASE}/related?bvid=${encodeURIComponent(bvid)}`);
        const list = Array.isArray(data.items) ? data.items : [];
        if (list.length === 0) return;

        wrap.innerHTML = `
            <div style="font-size:12.5px;font-weight:600;margin:6px 0 8px;">相关推荐</div>
            <div class="bili-grid">
                ${list.map((it) => `
                    <div class="bili-card" data-rel-bvid="${escapeHtml(it.bvid)}">
                        <div class="bili-thumb-wrap">
                            <img class="bili-thumb" loading="lazy" src="${proxyImg(it.pic)}" alt="" />
                            <div class="bili-thumb-meta">
                                <span>▶ ${formatCount(it.play)}</span>
                                <span>${escapeHtml(it.duration)}</span>
                            </div>
                        </div>
                        <div class="bili-card-info">
                            <div class="bili-card-title">${escapeHtml(it.title)}</div>
                            <div class="bili-card-author">UP: ${escapeHtml(it.author)}</div>
                        </div>
                    </div>
                `).join('')}
            </div>
        `;
        wrap.querySelectorAll('[data-rel-bvid]').forEach((card) => {
            card.addEventListener('click', () => openVideo(card.dataset.relBvid));
        });
    } catch {
        // ignore related videos error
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
        const startAudioOnly = getSettings().audioOnly;
        const q = epId ? `season_id=${seasonId}&ep_id=${epId}` : `season_id=${seasonId}`;
        const data = await fetchJsonSafe(`${API_BASE}/bangumi/detail?${q}${startAudioOnly ? '&audio=1' : ''}`);

        const v = data.video;
        state.currentVideo = v;
        state.comments = { oid: 0, page: 1, sort: state.comments.sort, total: 0, list: [], loading: false };
        document.getElementById('bili-comments-tab-btn').textContent = '评论';

        setMarqueeTitle(document.getElementById('bili-player-header-title'), v.title);
        videoEl.poster = proxyImg(v.pic);
        state.currentStreamHasVideo = !startAudioOnly;
        videoEl.src = startAudioOnly ? `${v.streamUrl}&audio=1` : v.streamUrl;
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

        setMarqueeTitle(document.getElementById('bili-player-header-title'), `[直播] ${live.title}`);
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
                    <img class="bili-comment-avatar" loading="lazy" src="${proxyImg(r.avatar, 'avatar')}" alt="" />
                    <div class="bili-comment-body">
                        <div class="bili-comment-user">
                            <span>${escapeHtml(r.uname)}</span>
                            <span class="bili-badge">Lv${r.level}</span>
                            ${r.isPinned ? '<span class="bili-badge">置顶</span>' : ''}
                            ${r.upLike ? '<span class="bili-badge">UP赞过</span>' : ''}
                        </div>
                        <div class="bili-comment-text">${escapeHtml(r.message)}</div>
                        <div class="bili-comment-meta">
                            <button class="bili-like-btn" data-like-count="${Number(r.like) || 0}" title="点赞">
                                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.283433333333333 2.0303066666666663C9.095466666666667 2.0083933333333333 8.921333333333333 2.09014 8.828166666666666 2.1991199999999997C8.424633333333333 2.6711333333333336 8.332133333333333 3.3649466666666665 8.029333333333334 3.9012466666666663C7.630633333333333 4.607453333333333 7.258833333333333 5.034486666666666 6.800866666666666 5.436006666666666C6.42382 5.7665733333333336 6.042199999999999 5.987959999999999 5.666666666666666 6.09112L5.666666666666666 13.1497C6.19062 13.1611 6.751966666666666 13.168333333333333 7.333333333333333 13.168333333333333C8.831233333333333 13.168333333333333 10.1019 13.120766666666665 10.958166666666665 13.076699999999999C11.565133333333332 13.045433333333332 12.091966666666666 12.7451 12.366466666666668 12.256733333333333C12.7516 11.571599999999998 13.2264 10.5669 13.514166666666664 9.3835C13.7823 8.2808 13.904599999999999 7.374333333333333 13.959466666666666 6.734999999999999C13.984933333333332 6.438646666666667 13.750433333333334 6.166686666666667 13.386666666666665 6.166686666666667L10.065133333333332 6.166686666666667C9.898433333333333 6.166686666666667 9.742666666666667 6.08362 9.649833333333333 5.945166666666666C9.536066666666667 5.775493333333333 9.560033333333333 5.5828533333333334 9.6312 5.403346666666666C9.783966666666666 5.013846666666666 9.983933333333333 4.432846666666666 10.062766666666667 3.90454C10.1406 3.3830066666666667 10.121599999999999 2.9639466666666667 9.917133333333332 2.57626C9.697399999999998 2.1596933333333332 9.448266666666665 2.0495266666666665 9.283433333333333 2.0303066666666663zM10.773433333333333 5.166686666666666L13.386666666666665 5.166686666666666C14.269133333333333 5.166686666666666 15.036999999999999 5.875273333333333 14.9558 6.8206C14.897 7.505533333333333 14.767199999999999 8.462733333333333 14.485833333333334 9.6198C14.170333333333334 10.917200000000001 13.6532 12.008466666666665 13.238166666666666 12.746766666666666C12.7729 13.574433333333333 11.910266666666667 14.029 11.009566666666666 14.075366666666667C10.14 14.120166666666666 8.851766666666666 14.168333333333333 7.333333333333333 14.168333333333333C5.862206666666666 14.168333333333333 4.51776 14.1231 3.565173333333333 14.079633333333334C2.4932333333333334 14.030733333333332 1.5939999999999999 13.234466666666666 1.4786599999999999 12.143466666666665C1.4028 11.426066666666665 1.3333333333333333 10.4978 1.3333333333333333 9.501666666666665C1.3333333333333333 8.588966666666666 1.3916466666666667 7.761233333333333 1.4598999999999998 7.104466666666667C1.5791666666666666 5.95696 2.5641 5.166686666666666 3.671693333333333 5.166686666666666L5.166666666666666 5.166686666666666C5.3793066666666665 5.166686666666666 5.709213333333333 5.063186666666667 6.141613333333333 4.68408C6.516733333333333 4.355193333333333 6.816366666666667 4.015666666666666 7.158533333333333 3.409613333333333C7.5023 2.8007333333333335 7.6041 2.0920066666666663 8.068066666666667 1.54932C8.372133333333332 1.1936466666666665 8.8718 0.9755333333333334 9.399233333333333 1.03704C9.949866666666665 1.10124 10.457733333333334 1.4577866666666666 10.801633333333331 2.109713333333333C11.148866666666665 2.767993333333333 11.143799999999999 3.4356599999999995 11.051833333333335 4.0520933333333335C10.993899999999998 4.44022 10.875366666666666 4.852359999999999 10.773433333333333 5.166686666666666zM4.666666666666666 13.122166666666667L4.666666666666666 6.166686666666667L3.671693333333333 6.166686666666667C3.029613333333333 6.166686666666667 2.5161533333333335 6.615046666666666 2.4545466666666664 7.207833333333333C2.3890599999999997 7.837933333333333 2.333333333333333 8.630433333333333 2.333333333333333 9.501666666666665C2.333333333333333 10.453433333333333 2.399833333333333 11.345266666666667 2.473113333333333 12.038333333333334C2.533993333333333 12.614133333333331 3.0083466666666667 13.053199999999999 3.6107466666666665 13.0807C3.9228066666666668 13.094899999999999 4.278173333333333 13.109333333333334 4.666666666666666 13.122166666666667z" fill="currentColor"></path></svg>
                                <span>${formatCount(r.like)}</span>
                            </button>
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

    panel.querySelectorAll('.bili-like-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const isLiked = btn.classList.toggle('liked');
            const base = Number(btn.dataset.likeCount) || 0;
            const span = btn.querySelector('span');
            if (span) span.textContent = formatCount(isLiked ? base + 1 : base);
        });
    });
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
                    <div style="display:flex;flex-wrap:wrap;gap:10px 14px;align-items:center;">
                        <label class="checkbox_label" for="bili-setting-fab" style="margin:0;">
                            <input id="bili-setting-fab" type="checkbox" ${settings.showFab ? 'checked' : ''} />
                            <span>桌面悬浮“B站”按钮</span>
                        </label>
                        <label class="checkbox_label" for="bili-setting-keepalive" style="margin:0;">
                            <input id="bili-setting-keepalive" type="checkbox" ${settings.bgKeepAlive ? 'checked' : ''} />
                            <span>后台音频保活</span>
                        </label>
                        <label class="checkbox_label" for="bili-setting-scroll-title" style="margin:0;">
                            <input id="bili-setting-scroll-title" type="checkbox" ${settings.scrollTitle ? 'checked' : ''} />
                            <span>标题滚动显示</span>
                        </label>
                        <label class="checkbox_label" for="bili-setting-spin-disc" style="margin:0;">
                            <input id="bili-setting-spin-disc" type="checkbox" ${settings.spinDisc ? 'checked' : ''} />
                            <span>悬浮窗圆盘旋转</span>
                        </label>
                    </div>
                    <div style="margin-top:10px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;">
                        <div>
                            <label for="bili-setting-default-size" style="font-size:12px;opacity:0.85;display:block;margin-bottom:3px;">默认打开模式</label>
                            <select id="bili-setting-default-size" class="text_pole" style="width:100%;box-sizing:border-box;">
                                <option value="half" ${settings.defaultSize === 'half' ? 'selected' : ''}>小窗模式</option>
                                <option value="full" ${settings.defaultSize === 'full' ? 'selected' : ''}>全屏模式</option>
                            </select>
                        </div>
                        <div>
                            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px;">
                                <label for="bili-setting-sleep" style="font-size:12px;opacity:0.85;">定时关闭</label>
                                <span id="bili-setting-sleep-status" style="font-size:11px;color:#fb7299;"></span>
                            </div>
                            <select id="bili-setting-sleep" class="text_pole" style="width:100%;box-sizing:border-box;">
                                <option value="0">关闭</option>
                                <option value="15">15 分钟后暂停</option>
                                <option value="30">30 分钟后暂停</option>
                                <option value="60">60 分钟后暂停</option>
                            </select>
                        </div>
                        <div>
                            <label for="bili-setting-open-top" style="font-size:12px;opacity:0.85;display:block;margin-bottom:3px;">打开距顶部 (px)</label>
                            <input id="bili-setting-open-top" class="text_pole" style="width:100%;box-sizing:border-box;" type="number" min="0" max="2000" value="${escapeHtml(settings.openTopPx)}" />
                        </div>
                        <div>
                            <label for="bili-setting-open-left" style="font-size:12px;opacity:0.85;display:block;margin-bottom:3px;">打开距左侧 (px，空=靠右)</label>
                            <input id="bili-setting-open-left" class="text_pole" style="width:100%;box-sizing:border-box;" type="number" min="0" max="3000" placeholder="自动" value="${escapeHtml(settings.openLeftPx)}" />
                        </div>
                    </div>
                    <div style="margin-top:8px;">
                        <label for="bili-setting-sessdata" style="font-size:12px;opacity:0.85;">
                            SESSDATA Cookie（推荐直接在面板点右上角头像扫码登录）：
                        </label>
                        <input id="bili-setting-sessdata" class="text_pole" type="password" placeholder="留空或粘贴 SESSDATA" value="${escapeHtml(settings.sessdata)}" />
                    </div>
                    <div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
                        <button id="bili-setting-save" class="menu_button" style="width:auto;flex:1;">保存设置</button>
                        <button id="bili-setting-open" class="menu_button" style="width:auto;flex:1;">打开 B 站面板</button>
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

    document.getElementById('bili-setting-keepalive').addEventListener('change', (e) => {
        getSettings().bgKeepAlive = e.target.checked;
        saveSettingsDebounced();
        syncToggleButtons();
        if (!e.target.checked) stopKeepAliveAudio();
    });

    document.getElementById('bili-setting-scroll-title').addEventListener('change', (e) => {
        getSettings().scrollTitle = e.target.checked;
        saveSettingsDebounced();
        refreshTitleMarquee();
    });

    document.getElementById('bili-setting-spin-disc').addEventListener('change', (e) => {
        getSettings().spinDisc = e.target.checked;
        saveSettingsDebounced();
        updateMiniPlayIcon();
    });

    document.getElementById('bili-setting-default-size').addEventListener('change', (e) => {
        getSettings().defaultSize = e.target.value;
        saveSettingsDebounced();
    });

    document.getElementById('bili-setting-open-top').addEventListener('input', (e) => {
        const val = e.target.value.trim();
        getSettings().openTopPx = val === '' ? 0 : Math.max(0, Number(val) || 0);
        saveSettingsDebounced();
    });

    document.getElementById('bili-setting-open-left').addEventListener('input', (e) => {
        const val = e.target.value.trim();
        getSettings().openLeftPx = val === '' ? '' : Math.max(0, Number(val) || 0);
        saveSettingsDebounced();
    });

    document.getElementById('bili-setting-sleep').addEventListener('change', (e) => {
        setSleepTimerMinutes(Number(e.target.value));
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
