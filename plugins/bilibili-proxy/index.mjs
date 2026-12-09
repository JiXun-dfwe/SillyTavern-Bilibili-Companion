import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import zlib from 'node:zlib';

export const info = {
    id: 'bilibili-proxy',
    name: 'Bilibili Proxy',
    description: 'Mobile-friendly Bilibili API, WBI signer, cover image, and MP4 Range stream proxy for SillyTavern.',
};

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

const MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
    27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
    37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
    22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

let wbiCache = { mixinKey: '', expiresAt: 0 };
let wbiInFlight = null;
let buvidCache = { buvid3: '', buvid4: '', expiresAt: 0 };
let buvidInFlight = null;
let userSessdata = '';

// Cache resolved MP4 URLs briefly so <video> Range requests don't re-hit playurl every seek
const playUrlCache = new Map();
const playUrlInFlight = new Map();
const liveUrlCache = new Map();
const PLAY_URL_TTL_MS = 15 * 60 * 1000;

// Bounded LRU cache for proxied thumbnails/avatars to cut mobile LAN & upstream latency
const imgCache = new Map();
const imgInFlight = new Map();
let imgCacheBytes = 0;
const IMG_CACHE_MAX_ITEMS = 150;
const IMG_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const IMG_CACHE_MAX_SINGLE = 512 * 1024;
const IMG_CACHE_TTL_MS = 15 * 60 * 1000;

function getCachedImg(url) {
    const entry = imgCache.get(url);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        imgCache.delete(url);
        imgCacheBytes -= entry.buf.length;
        return null;
    }
    // Refresh LRU order
    imgCache.delete(url);
    imgCache.set(url, entry);
    return entry;
}

function setCachedImg(url, buf, contentType) {
    if (!buf || buf.length === 0 || buf.length > IMG_CACHE_MAX_SINGLE) return;
    const existing = imgCache.get(url);
    if (existing) {
        imgCache.delete(url);
        imgCacheBytes -= existing.buf.length;
    }
    while (imgCache.size >= IMG_CACHE_MAX_ITEMS || imgCacheBytes + buf.length > IMG_CACHE_MAX_BYTES) {
        const oldestKey = imgCache.keys().next().value;
        if (!oldestKey) break;
        const oldest = imgCache.get(oldestKey);
        imgCache.delete(oldestKey);
        if (oldest) imgCacheBytes -= oldest.buf.length;
    }
    imgCache.set(url, { buf, contentType, expiresAt: Date.now() + IMG_CACHE_TTL_MS });
    imgCacheBytes += buf.length;
}

function getMixinKey(orig) {
    return MIXIN_KEY_ENC_TAB.map((n) => orig[n]).join('').slice(0, 32);
}

function md5(str) {
    return crypto.createHash('md5').update(str).digest('hex');
}

async function ensureBuvid() {
    const now = Date.now();
    if (buvidCache.buvid3 && now < buvidCache.expiresAt) {
        return buvidCache;
    }
    if (buvidInFlight) return buvidInFlight;
    buvidInFlight = (async () => {
        try {
            const resp = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
                headers: { 'User-Agent': USER_AGENT, Referer: REFERER },
            });
            const json = await resp.json();
            if (json?.code === 0 && json?.data?.b_3) {
                buvidCache = {
                    buvid3: json.data.b_3,
                    buvid4: json.data.b_4 || '',
                    expiresAt: Date.now() + 6 * 60 * 60 * 1000,
                };
            }
        } catch (err) {
            console.warn('[bilibili-proxy] Failed to fetch buvid3:', err.message);
        } finally {
            buvidInFlight = null;
        }
        return buvidCache;
    })();
    return buvidInFlight;
}

function buildCookieHeader() {
    const parts = [];
    if (buvidCache.buvid3) parts.push(`buvid3=${buvidCache.buvid3}`);
    if (buvidCache.buvid4) parts.push(`buvid4=${buvidCache.buvid4}`);
    if (userSessdata) parts.push(`SESSDATA=${userSessdata}`);
    return parts.join('; ');
}

async function biliFetchJson(url) {
    await ensureBuvid();
    const headers = {
        'User-Agent': USER_AGENT,
        Referer: REFERER,
        Accept: 'application/json, text/plain, */*',
    };
    const cookie = buildCookieHeader();
    if (cookie) headers.Cookie = cookie;

    const resp = await fetch(url, { headers });
    const text = await resp.text();
    let json;
    try {
        json = JSON.parse(text);
    } catch {
        throw new Error(`Bilibili returned non-JSON (HTTP ${resp.status})`);
    }
    if (!resp.ok) {
        throw new Error(json?.message || `Bilibili HTTP ${resp.status}`);
    }
    return json;
}

async function getWbiMixinKey() {
    const now = Date.now();
    if (wbiCache.mixinKey && now < wbiCache.expiresAt) {
        return wbiCache.mixinKey;
    }
    if (wbiInFlight) return wbiInFlight;
    wbiInFlight = (async () => {
        try {
            const json = await biliFetchJson('https://api.bilibili.com/x/web-interface/nav');
            const imgUrl = json?.data?.wbi_img?.img_url;
            const subUrl = json?.data?.wbi_img?.sub_url;
            if (!imgUrl || !subUrl) {
                throw new Error('Failed to obtain WBI keys from Bilibili');
            }
            const imgKey = imgUrl.slice(imgUrl.lastIndexOf('/') + 1, imgUrl.lastIndexOf('.'));
            const subKey = subUrl.slice(subUrl.lastIndexOf('/') + 1, subUrl.lastIndexOf('.'));
            const mixinKey = getMixinKey(imgKey + subKey);
            wbiCache = { mixinKey, expiresAt: Date.now() + 10 * 60 * 1000 };
            return mixinKey;
        } finally {
            wbiInFlight = null;
        }
    })();
    return wbiInFlight;
}

async function signWbiParams(params) {
    const mixinKey = await getWbiMixinKey();
    const currTime = Math.round(Date.now() / 1000);
    const allParams = { ...params, wts: currTime };
    const chrFilter = /[!'()*]/g;
    const query = Object.keys(allParams)
        .sort()
        .map((key) => {
            const value = String(allParams[key]).replace(chrFilter, '');
            return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
        })
        .join('&');
    const wRid = md5(query + mixinKey);
    return `${query}&w_rid=${wRid}`;
}

function decodeXmlEntities(str) {
    return String(str || '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function encodeBiliPacket(op, bodyStr) {
    const body = Buffer.from(bodyStr, 'utf8');
    const header = Buffer.alloc(16);
    header.writeUInt32BE(16 + body.length, 0);
    header.writeUInt16BE(16, 4);
    header.writeUInt16BE(1, 6);
    header.writeUInt32BE(op, 8);
    header.writeUInt32BE(1, 12);
    return Buffer.concat([header, body]);
}

function parseBiliPackets(buf, onDanmu) {
    let offset = 0;
    while (offset + 16 <= buf.length) {
        const packetLen = buf.readUInt32BE(offset);
        const headerLen = buf.readUInt16BE(offset + 4);
        const protoVer = buf.readUInt16BE(offset + 6);
        const op = buf.readUInt32BE(offset + 8);
        if (packetLen < 16 || offset + packetLen > buf.length) break;

        const body = buf.subarray(offset + headerLen, offset + packetLen);
        if (op === 5) {
            if (protoVer === 2) {
                try {
                    parseBiliPackets(zlib.inflateSync(body), onDanmu);
                } catch { /* ignore */ }
            } else if (protoVer === 3) {
                try {
                    parseBiliPackets(zlib.brotliDecompressSync(body), onDanmu);
                } catch { /* ignore */ }
            } else {
                try {
                    const msg = JSON.parse(body.toString('utf8'));
                    if (msg?.cmd?.startsWith('DANMU_MSG') && Array.isArray(msg.info)) {
                        const text = String(msg.info[1] || '');
                        const uname = String(msg.info[2]?.[1] || '');
                        const colorInt = Number(msg.info[0]?.[3]) || 16777215;
                        const color = `#${colorInt.toString(16).padStart(6, '0')}`;
                        if (text) onDanmu({ text, uname, color });
                    }
                } catch { /* ignore */ }
            }
        }
        offset += packetLen;
    }
}

function connectLiveDanmuWs({ host, port, roomId, uid, token, onDanmu, onError }) {
    const key = crypto.randomBytes(16).toString('base64');
    let socket = null;
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);
    let hbTimer = null;
    let closed = false;

    const sendWsFrame = (payloadBuf, opcode = 0x02) => {
        if (closed || !socket || socket.destroyed) return;
        const mask = crypto.randomBytes(4);
        const len = payloadBuf.length;
        let header;
        if (len < 126) {
            header = Buffer.alloc(6);
            header[0] = 0x80 | opcode;
            header[1] = 0x80 | len;
            mask.copy(header, 2);
        } else if (len < 65536) {
            header = Buffer.alloc(8);
            header[0] = 0x80 | opcode;
            header[1] = 0x80 | 126;
            header.writeUInt16BE(len, 2);
            mask.copy(header, 4);
        } else {
            header = Buffer.alloc(14);
            header[0] = 0x80 | opcode;
            header[1] = 0x80 | 127;
            header.writeBigUInt64BE(BigInt(len), 2);
            mask.copy(header, 10);
        }
        const masked = Buffer.alloc(len);
        for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
        socket.write(Buffer.concat([header, masked]));
    };

    socket = tls.connect({ host, port, servername: host }, () => {
        const req = [
            `GET /sub HTTP/1.1`,
            `Host: ${host}:${port}`,
            `Upgrade: websocket`,
            `Connection: Upgrade`,
            `Sec-WebSocket-Key: ${key}`,
            `Sec-WebSocket-Version: 13`,
            `User-Agent: ${USER_AGENT}`,
            `Origin: https://live.bilibili.com`,
            '',
            '',
        ].join('\r\n');
        socket.write(req);
    });

    socket.on('data', (chunk) => {
        recvBuf = Buffer.concat([recvBuf, chunk]);
        if (!upgraded) {
            const idx = recvBuf.indexOf('\r\n\r\n');
            if (idx === -1) return;
            upgraded = true;
            recvBuf = recvBuf.subarray(idx + 4);
            const authPayload = JSON.stringify({
                uid: Number(uid) || 0,
                roomid: Number(roomId),
                protover: 3,
                platform: 'web',
                type: 2,
                key: token || '',
            });
            sendWsFrame(encodeBiliPacket(7, authPayload));
            hbTimer = setInterval(() => {
                sendWsFrame(encodeBiliPacket(2, '[object Object]'));
            }, 30000);
        }

        while (recvBuf.length >= 2) {
            const b0 = recvBuf[0];
            const b1 = recvBuf[1];
            const opcode = b0 & 0x0f;
            const isMasked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let pos = 2;
            if (len === 126) {
                if (recvBuf.length < 4) break;
                len = recvBuf.readUInt16BE(2);
                pos = 4;
            } else if (len === 127) {
                if (recvBuf.length < 10) break;
                len = Number(recvBuf.readBigUInt64BE(2));
                pos = 10;
            }
            if (isMasked) pos += 4;
            if (recvBuf.length < pos + len) break;

            let payload = recvBuf.subarray(pos, pos + len);
            if (isMasked) {
                const m = recvBuf.subarray(pos - 4, pos);
                const unmasked = Buffer.alloc(len);
                for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ m[i & 3];
                payload = unmasked;
            }
            recvBuf = recvBuf.subarray(pos + len);

            if (opcode === 0x08) {
                close();
                break;
            } else if (opcode === 0x09) {
                sendWsFrame(payload, 0x0a);
            } else if (opcode === 0x01 || opcode === 0x02) {
                parseBiliPackets(payload, onDanmu);
            }
        }
    });

    const close = () => {
        if (closed) return;
        closed = true;
        if (hbTimer) clearInterval(hbTimer);
        if (socket && !socket.destroyed) socket.destroy();
    };

    socket.on('error', (err) => {
        if (!closed && onError) onError(err);
        close();
    });
    socket.on('close', close);

    return close;
}
function stripEmTags(text) {
    return String(text || '').replace(/<\/?em[^>]*>/gi, '');
}

function formatDuration(sec) {
    if (typeof sec === 'string') return sec;
    const s = Number(sec) || 0;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${String(rem).padStart(2, '0')}`;
}

function normalizeVideoItem(item) {
    const bvid = item.bvid || '';
    const pic = (item.pic || '').replace(/^http:/, 'https:');
    return {
        bvid,
        aid: item.aid || item.id || 0,
        cid: item.cid || 0,
        title: stripEmTags(item.title),
        pic,
        author: item.owner?.name || item.author || '',
        face: (item.owner?.face || '').replace(/^http:/, 'https:'),
        duration: formatDuration(item.duration),
        play: item.stat?.view ?? item.play ?? 0,
        danmaku: item.stat?.danmaku ?? item.video_review ?? 0,
        pubdate: item.pubdate || 0,
    };
}

async function resolvePlayableUrl(bvid, cid, epId = 0, audioOnly = false) {
    const key = `${epId ? `pgc:${epId}` : bvid}:${cid}:${audioOnly ? 'a' : 'v'}`;
    const cached = playUrlCache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
        return cached.url;
    }
    if (playUrlInFlight.has(key)) {
        return playUrlInFlight.get(key);
    }

    const promise = (async () => {
        try {
            return await resolvePlayableUrlUncached(key, bvid, cid, epId, audioOnly);
        } finally {
            playUrlInFlight.delete(key);
        }
    })();
    playUrlInFlight.set(key, promise);
    return promise;
}

async function resolvePlayableUrlUncached(key, bvid, cid, epId = 0, audioOnly = false) {

    if (audioOnly) {
        try {
            const params = epId
                ? { ep_id: epId, cid, qn: 64, fnval: 16, fnver: 0, fourk: 0 }
                : { bvid, cid, qn: 64, fnval: 16, fnver: 0, fourk: 0 };
            const q = await signWbiParams(params);
            const endpoint = epId
                ? `https://api.bilibili.com/pgc/player/web/v2/playurl?${q}`
                : `https://api.bilibili.com/x/player/wbi/playurl?${q}`;
            const json = await biliFetchJson(endpoint);
            const dash = json?.data?.dash || json?.result?.video_info?.dash || json?.result?.dash;
            const audioStream = Array.isArray(dash?.audio) && dash.audio.length > 0 ? dash.audio[0] : null;
            const audioUrl = audioStream?.baseUrl || audioStream?.base_url;
            if (audioUrl) {
                playUrlCache.set(key, { url: audioUrl, expiresAt: Date.now() + PLAY_URL_TTL_MS });
                return audioUrl;
            }
        } catch {
            // Fallback to single-stream MP4 below
        }
    }

    if (epId) {
        const pgcQuery = await signWbiParams({
            ep_id: epId,
            cid,
            qn: 64,
            fnval: 1,
            fnver: 0,
            fourk: 0,
        });
        let pgcJson = await biliFetchJson(`https://api.bilibili.com/pgc/player/web/v2/playurl?${pgcQuery}`);
        let durl = pgcJson?.result?.video_info?.durl || pgcJson?.result?.durl;
        if (!Array.isArray(durl) || !durl[0]?.url) {
            pgcJson = await biliFetchJson(`https://api.bilibili.com/pgc/player/web/playurl?ep_id=${epId}&cid=${cid}&qn=64&fnval=1`);
            durl = pgcJson?.result?.durl;
        }
        if (!Array.isArray(durl) || !durl[0]?.url) {
            throw new Error(pgcJson?.message || '番剧播放地址获取失败（可能需要大会员或受地区限制）');
        }
        const mp4Url = durl[0].url;
        playUrlCache.set(key, { url: mp4Url, expiresAt: Date.now() + PLAY_URL_TTL_MS });
        return mp4Url;
    }

    // fnval=1 requests single-stream MP4 (best compatibility for iOS Safari / Android mobile browsers)
    let query = await signWbiParams({
        bvid,
        cid,
        qn: 64,
        fnval: 1,
        fnver: 0,
        fourk: 0,
    });
    let json = await biliFetchJson(`https://api.bilibili.com/x/player/wbi/playurl?${query}`);
    if (json?.code !== 0 || !Array.isArray(json?.data?.durl) || !json.data.durl[0]?.url) {
        query = await signWbiParams({
            bvid,
            cid,
            qn: 64,
            fnval: 1,
            fnver: 0,
            fourk: 0,
            platform: 'html5',
            high_quality: 1,
        });
        json = await biliFetchJson(`https://api.bilibili.com/x/player/wbi/playurl?${query}`);
    }
    if (json?.code !== 0) {
        throw new Error(json?.message || `playurl error ${json?.code}`);
    }

    const durl = json?.data?.durl;
    if (!Array.isArray(durl) || durl.length === 0 || !durl[0].url) {
        throw new Error('No playable MP4 stream returned');
    }

    const mp4Url = durl[0].url;
    playUrlCache.set(key, { url: mp4Url, expiresAt: Date.now() + PLAY_URL_TTL_MS });
    return mp4Url;
}

function isAllowedMediaHost(hostname) {
    return (
        hostname.endsWith('.hdslb.com') ||
        hostname === 'hdslb.com' ||
        hostname.endsWith('.bilivideo.com') ||
        hostname.endsWith('.bilivideo.cn') ||
        hostname.includes('bilivideo')
    );
}

function isAllowedImageHost(hostname) {
    return (
        hostname.endsWith('.hdslb.com') ||
        hostname === 'hdslb.com' ||
        hostname.endsWith('.bilivideo.com')
    );
}

/**
 * Initialize Bilibili proxy routes under /api/plugins/bilibili-proxy
 * @param {import('express').Router} router
 */
export async function init(router) {
    // Non-blocking startup pre-warm so the first request skips cold-start buvid/WBI latency
    ensureBuvid().then(() => getWbiMixinKey()).catch(() => {});

    router.get('/health', (_req, res) => {
        res.json({ ok: true, hasSessdata: Boolean(userSessdata) });
    });

    router.post('/config', (req, res) => {
        const sessdata = typeof req.body?.sessdata === 'string' ? req.body.sessdata.trim() : '';
        userSessdata = sessdata;
        wbiCache = { mixinKey: '', expiresAt: 0 };
        playUrlCache.clear();
        res.json({ ok: true, hasSessdata: Boolean(userSessdata) });
    });

    // 首页推荐 (Home feed)
    router.get('/rcmd', async (req, res) => {
        try {
            const freshIdx = Number(req.query.page) || 1;
            const query = await signWbiParams({
                fresh_idx: freshIdx,
                fresh_idx_1h: freshIdx,
                ps: 16,
                feed_version: 'V8',
                fresh_type: 4,
            });
            const json = await biliFetchJson(`https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd?${query}`);
            if (json?.code === 0 && Array.isArray(json?.data?.item) && json.data.item.length > 0) {
                const items = json.data.item
                    .filter((it) => it.bvid && it.goto === 'av')
                    .map(normalizeVideoItem);
                return res.json({ ok: true, items });
            }

            // Fallback to popular if rcmd is empty/blocked
            const popJson = await biliFetchJson(`https://api.bilibili.com/x/web-interface/popular?pn=${freshIdx}&ps=16`);
            const items = (popJson?.data?.list || []).map(normalizeVideoItem);
            return res.json({ ok: true, items, fallback: true });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 热门 / 排行榜 (Popular & Ranking)
    router.get('/popular', async (req, res) => {
        try {
            const type = req.query.type === 'ranking' ? 'ranking' : 'popular';
            const pn = Math.max(1, Number(req.query.page) || 1);
            if (type === 'ranking') {
                const json = await biliFetchJson('https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all');
                if (json?.code !== 0) {
                    throw new Error(json?.message || `Bilibili error ${json?.code}`);
                }
                const list = (json?.data?.list || []).slice((pn - 1) * 20, pn * 20).map(normalizeVideoItem);
                return res.json({ ok: true, items: list });
            } else {
                const json = await biliFetchJson(`https://api.bilibili.com/x/web-interface/popular?pn=${pn}&ps=20`);
                if (json?.code !== 0) {
                    throw new Error(json?.message || `Bilibili error ${json?.code}`);
                }
                const list = (json?.data?.list || []).map(normalizeVideoItem);
                return res.json({ ok: true, items: list });
            }
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 关键词搜索 (Keyword Search: video / bangumi / live)
    router.get('/search', async (req, res) => {
        try {
            const keyword = String(req.query.keyword || '').trim();
            if (!keyword) {
                return res.status(400).json({ ok: false, error: 'Missing keyword' });
            }
            const page = Math.max(1, Number(req.query.page) || 1);
            const scope = req.query.scope === 'bangumi' ? 'media_bangumi' : req.query.scope === 'live' ? 'live_room' : 'video';
            const query = await signWbiParams({
                search_type: scope,
                keyword,
                page,
                page_size: 20,
            });
            const json = await biliFetchJson(`https://api.bilibili.com/x/web-interface/wbi/search/type?${query}`);
            if (json?.code !== 0) {
                throw new Error(json?.message || `Search error ${json?.code}`);
            }

            if (scope === 'media_bangumi') {
                const list = (json?.data?.result || []).map((it) => ({
                    itemType: 'bangumi',
                    seasonId: it.season_id,
                    title: stripEmTags(it.title),
                    pic: (it.cover || '').replace(/^http:/, 'https:'),
                    author: it.styles || '番剧',
                    duration: it.index_show || '',
                    play: it.media_score?.score ? `${it.media_score.score}分` : '番剧',
                }));
                return res.json({ ok: true, items: list });
            }

            if (scope === 'live_room') {
                const list = (json?.data?.result || []).map((it) => ({
                    itemType: 'live',
                    roomId: it.roomid,
                    title: stripEmTags(it.title),
                    pic: (it.user_cover || it.cover || '').replace(/^http:/, 'https:'),
                    author: stripEmTags(it.uname),
                    duration: it.cate_name || '直播',
                    play: it.online || 0,
                }));
                return res.json({ ok: true, items: list });
            }

            const list = (json?.data?.result || [])
                .filter((it) => it.bvid)
                .map(normalizeVideoItem);
            res.json({ ok: true, items: list });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 番剧索引列表
    router.get('/bangumi/list', async (req, res) => {
        try {
            const page = Math.max(1, Number(req.query.page) || 1);
            const url = `https://api.bilibili.com/pgc/season/index/result?season_version=-1&spoken_language_type=-1&area=-1&is_finish=-1&copyright=-1&season_status=-1&season_month=-1&year=-1&style_id=-1&order=3&st=1&sort=0&page=${page}&season_type=1&pagesize=16&type=1`;
            const json = await biliFetchJson(url);
            if (json?.code !== 0) {
                throw new Error(json?.message || `Bangumi error ${json?.code}`);
            }
            const list = (json?.data?.list || []).map((it) => ({
                itemType: 'bangumi',
                seasonId: it.season_id,
                title: it.title,
                pic: (it.cover || '').replace(/^http:/, 'https:'),
                author: it.badge || '番剧',
                duration: it.index_show || '',
                play: it.order || '',
            }));
            res.json({ ok: true, items: list });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 番剧详情与播放地址
    router.get('/bangumi/detail', async (req, res) => {
        try {
            const seasonId = Number(req.query.season_id);
            const epIdParam = Number(req.query.ep_id);
            if (!seasonId && !epIdParam) {
                return res.status(400).json({ ok: false, error: 'Missing season_id or ep_id' });
            }
            const paramStr = seasonId ? `season_id=${seasonId}` : `ep_id=${epIdParam}`;
            const json = await biliFetchJson(`https://api.bilibili.com/pgc/view/web/season?${paramStr}`);
            if (json?.code !== 0 || !json?.result) {
                throw new Error(json?.message || '番剧信息获取失败');
            }
            const r = json.result;
            const episodes = (r.episodes || []).map((ep, idx) => ({
                epId: ep.id,
                aid: ep.aid,
                cid: ep.cid,
                bvid: ep.bvid || '',
                page: idx + 1,
                part: ep.long_title ? `${ep.title} ${ep.long_title}` : String(ep.title || `第${idx + 1}话`),
                badge: ep.badge || '',
            }));
            if (episodes.length === 0) {
                throw new Error('该番剧暂无可播放剧集');
            }
            const target = (epIdParam && episodes.find((e) => e.epId === epIdParam)) || episodes[0];
            const audioOnly = req.query.audio === '1';

            // Non-blocking pre-warm: /stream will join the same in-flight promise
            resolvePlayableUrl(target.bvid || `ep${target.epId}`, target.cid, target.epId, audioOnly).catch(() => {});

            res.json({
                ok: true,
                video: {
                    isBangumi: true,
                    seasonId: r.season_id,
                    epId: target.epId,
                    bvid: target.bvid || `ep${target.epId}`,
                    aid: target.aid,
                    cid: target.cid,
                    title: `${r.title} - ${target.part}`,
                    desc: r.evaluate || '',
                    pic: (r.cover || '').replace(/^http:/, 'https:'),
                    owner: { name: r.styles?.join(' / ') || 'B站番剧', face: '' },
                    stat: {
                        view: r.stat?.views || 0,
                        danmaku: r.stat?.danmakus || 0,
                        like: r.stat?.favorites || 0,
                    },
                    pages: episodes,
                    streamUrl: `/api/plugins/bilibili-proxy/stream?bvid=${encodeURIComponent(target.bvid || `ep${target.epId}`)}&cid=${target.cid}&ep_id=${target.epId}`,
                },
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 热门直播列表
    router.get('/live/list', async (req, res) => {
        try {
            const page = Math.max(1, Number(req.query.page) || 1);
            let json = null;
            try {
                json = await biliFetchJson(
                    `https://api.live.bilibili.com/xlive/web-interface/v1/second/getList?platform=web&parent_area_id=0&area_id=0&sort_type=online&page=${page}`,
                );
            } catch {
                json = null;
            }
            if (!json || json?.code !== 0 || !Array.isArray(json?.data?.list)) {
                json = await biliFetchJson(
                    `https://api.live.bilibili.com/room/v3/area/getRoomList?platform=web&parent_area_id=0&area_id=0&sort_type=online&page=${page}&page_size=20`,
                );
            }
            if (json?.code !== 0) {
                throw new Error(json?.message || `Live list error ${json?.code}`);
            }
            const list = (json?.data?.list || []).map((it) => ({
                itemType: 'live',
                roomId: it.roomid,
                title: it.title,
                pic: (it.cover || it.user_cover || it.system_cover || '').replace(/^http:/, 'https:'),
                author: it.uname,
                duration: it.area_name || '直播中',
                play: it.online || 0,
            }));
            res.json({ ok: true, items: list });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 直播间详情与 HLS 流地址
    router.get('/live/play', async (req, res) => {
        try {
            const roomId = Number(req.query.room_id);
            if (!roomId) return res.status(400).json({ ok: false, error: 'Missing room_id' });

            const infoJson = await biliFetchJson(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${roomId}`);
            if (infoJson?.code !== 0 || !infoJson?.data) {
                throw new Error(infoJson?.message || '直播间信息获取失败');
            }
            const infoData = infoJson.data;
            const realRoomId = infoData.room_id || roomId;
            if (infoData.live_status !== 1) {
                throw new Error('主播当前未开播');
            }

            let anchorName = `主播 ${infoData.uid}`;
            try {
                const anchorJson = await biliFetchJson(`https://api.live.bilibili.com/live_user/v1/Master/info?uid=${infoData.uid}`);
                if (anchorJson?.code === 0 && anchorJson?.data?.info?.uname) {
                    anchorName = anchorJson.data.info.uname;
                }
            } catch { /* ignore */ }

            const playJson = await biliFetchJson(
                `https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=${realRoomId}&protocol=0,1&format=0,1,2&codec=0,1&qn=10000&platform=web&ptype=8`,
            );
            const streams = playJson?.data?.playurl_info?.playurl?.stream || [];
            let m3u8Upstream = '';
            // Prefer http_hls + ts + avc for best compatibility across mobile Safari & hls.js
            const hlsStream = streams.find((s) => s.protocol_name === 'http_hls');
            if (hlsStream && Array.isArray(hlsStream.format)) {
                const fmt = hlsStream.format.find((f) => f.format_name === 'ts') || hlsStream.format[0];
                const codec = fmt?.codec?.find((c) => c.codec_name === 'avc') || fmt?.codec?.[0];
                const ui = codec?.url_info?.[0];
                if (codec?.base_url && ui?.host) {
                    m3u8Upstream = `${ui.host}${codec.base_url}${ui.extra || ''}`;
                }
            }
            if (!m3u8Upstream) {
                throw new Error('未找到可用的 HLS 直播流');
            }

            liveUrlCache.set(String(realRoomId), { url: m3u8Upstream, expiresAt: Date.now() + 60 * 60 * 1000 });

            res.json({
                ok: true,
                live: {
                    roomId: realRoomId,
                    title: infoData.title,
                    uname: anchorName,
                    cover: (infoData.user_cover || infoData.keyframe || '').replace(/^http:/, 'https:'),
                    areaName: infoData.area_name || '',
                    online: infoData.online || 0,
                    desc: infoData.description || '',
                    m3u8Url: `/api/plugins/bilibili-proxy/live/m3u8?room_id=${realRoomId}`,
                },
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 直播 M3U8 代理（重写分片为本地代理路径）
    router.get('/live/m3u8', async (req, res) => {
        try {
            const roomId = String(req.query.room_id || '').trim();
            const cached = liveUrlCache.get(roomId);
            if (!cached) return res.status(404).send('Live stream not initialized');

            const upstream = await fetch(cached.url, {
                headers: { 'User-Agent': USER_AGENT, Referer: 'https://live.bilibili.com/' },
            });
            if (!upstream.ok) return res.status(upstream.status).send('Upstream m3u8 error');

            const text = await upstream.text();
            const baseUrl = cached.url;
            const lines = text.split('\n').map((line) => {
                const trimmed = line.trim();
                if (!trimmed) return line;
                if (trimmed.startsWith('#')) {
                    return trimmed.replace(/URI="([^"]+)"/g, (_m, uri) => {
                        const abs = new URL(uri, baseUrl).toString();
                        return `URI="/api/plugins/bilibili-proxy/live/seg?url=${encodeURIComponent(abs)}"`;
                    });
                }
                const abs = new URL(trimmed, baseUrl).toString();
                return `/api/plugins/bilibili-proxy/live/seg?url=${encodeURIComponent(abs)}`;
            });

            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.send(lines.join('\n'));
        } catch (err) {
            res.status(502).send(err.message);
        }
    });

    // 直播分片代理
    router.get('/live/seg', async (req, res) => {
        const controller = new AbortController();
        let nodeStream = null;
        req.on('close', () => {
            controller.abort();
            if (nodeStream && !nodeStream.destroyed) nodeStream.destroy();
        });
        try {
            const rawUrl = String(req.query.url || '').trim();
            const parsed = new URL(rawUrl);
            if (!['http:', 'https:'].includes(parsed.protocol) || !isAllowedMediaHost(parsed.hostname)) {
                return res.status(403).send('Forbidden host');
            }
            const upstream = await fetch(parsed.toString(), {
                headers: { 'User-Agent': USER_AGENT, Referer: 'https://live.bilibili.com/' },
                signal: controller.signal,
            });
            if (!upstream.ok) return res.status(upstream.status).end();

            res.setHeader('Cache-Control', 'no-transform');
            res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp2t');
            const cl = upstream.headers.get('content-length');
            if (cl) res.setHeader('Content-Length', cl);

            if (upstream.body) {
                nodeStream = Readable.fromWeb(upstream.body);
                nodeStream.on('error', () => {
                    if (!res.headersSent) res.status(502).end();
                    else res.end();
                });
                nodeStream.pipe(res);
            } else {
                res.end();
            }
        } catch (err) {
            if (err.name === 'AbortError') return;
            if (!res.headersSent) res.status(502).end();
        }
    });

    // 视频详情 + 播放地址 (Video detail + stream URL)
    router.get('/video', async (req, res) => {
        try {
            const bvid = String(req.query.bvid || '').trim();
            if (!/^BV[0-9A-Za-z]+$/.test(bvid)) {
                return res.status(400).json({ ok: false, error: 'Invalid bvid' });
            }
            const viewJson = await biliFetchJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
            if (viewJson?.code !== 0 || !viewJson?.data) {
                throw new Error(viewJson?.message || `View error ${viewJson?.code}`);
            }
            const d = viewJson.data;
            const requestedCid = Number(req.query.cid) || d.cid;
            const audioOnly = req.query.audio === '1';

            // Non-blocking pre-warm: /stream will join the same in-flight promise
            resolvePlayableUrl(bvid, requestedCid, 0, audioOnly).catch(() => {});

            res.json({
                ok: true,
                video: {
                    bvid: d.bvid,
                    aid: d.aid,
                    cid: requestedCid,
                    title: d.title,
                    desc: d.desc || '',
                    pic: (d.pic || '').replace(/^http:/, 'https:'),
                    owner: {
                        name: d.owner?.name || '',
                        face: (d.owner?.face || '').replace(/^http:/, 'https:'),
                    },
                    stat: {
                        view: d.stat?.view || 0,
                        danmaku: d.stat?.danmaku || 0,
                        like: d.stat?.like || 0,
                        coin: d.stat?.coin || 0,
                        favorite: d.stat?.favorite || 0,
                    },
                    pages: (d.pages || []).map((p) => ({
                        cid: p.cid,
                        page: p.page,
                        part: p.part,
                        duration: formatDuration(p.duration),
                    })),
                    streamUrl: `/api/plugins/bilibili-proxy/stream?bvid=${encodeURIComponent(d.bvid)}&cid=${requestedCid}`,
                },
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 视频流代理（支持 HTTP Range，兼容 iOS Safari / Android 移动浏览器，禁用 Express 压缩缓冲）
    router.get('/stream', async (req, res) => {
        const controller = new AbortController();
        let nodeStream = null;
        req.on('close', () => {
            controller.abort();
            if (nodeStream && !nodeStream.destroyed) {
                nodeStream.destroy();
            }
        });

        try {
            const bvid = String(req.query.bvid || '').trim();
            const cid = Number(req.query.cid);
            const epId = Number(req.query.ep_id) || 0;
            const audioOnly = req.query.audio === '1';
            if ((!bvid || !cid)) {
                return res.status(400).send('Invalid bvid or cid');
            }

            const mp4Url = await resolvePlayableUrl(bvid, cid, epId, audioOnly);
            await ensureBuvid();

            const headers = {
                'User-Agent': USER_AGENT,
                Referer: REFERER,
            };
            const cookie = buildCookieHeader();
            if (cookie) headers.Cookie = cookie;
            if (req.headers.range) {
                headers.Range = req.headers.range;
            }

            let upstream = await fetch(mp4Url, { headers, signal: controller.signal });
            if (upstream.status === 403 || upstream.status === 410) {
                playUrlCache.delete(`${epId ? `pgc:${epId}` : bvid}:${cid}:${audioOnly ? 'a' : 'v'}`);
                const freshUrl = await resolvePlayableUrl(bvid, cid, epId, audioOnly);
                upstream = await fetch(freshUrl, { headers, signal: controller.signal });
            }
            if (!upstream.ok && upstream.status !== 206) {
                return res.status(upstream.status).send('Upstream video error');
            }

            res.status(upstream.status);
            res.setHeader('Cache-Control', 'no-transform');
            res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
            res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
            for (const h of ['content-length', 'content-range']) {
                const val = upstream.headers.get(h);
                if (val) res.setHeader(h, val);
            }

            if (upstream.body) {
                nodeStream = Readable.fromWeb(upstream.body);
                nodeStream.on('error', () => {
                    if (!res.headersSent) res.status(502).end();
                    else res.end();
                });
                nodeStream.pipe(res);
            } else {
                res.end();
            }
        } catch (err) {
            if (err.name === 'AbortError') return;
            if (!res.headersSent) {
                res.status(502).send(err.message);
            }
        }
    });

    // 封面与头像代理（防盗链处理 + 域名白名单 + LRU 内存缓存 + 并发去重）
    router.get('/img', async (req, res) => {
        const controller = new AbortController();
        let nodeStream = null;
        req.on('close', () => {
            controller.abort();
            if (nodeStream && !nodeStream.destroyed) nodeStream.destroy();
        });
        try {
            const rawUrl = String(req.query.url || '').trim();
            if (!rawUrl) return res.status(400).send('Missing url');

            const parsed = new URL(rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl);
            if (!['http:', 'https:'].includes(parsed.protocol) || !isAllowedImageHost(parsed.hostname)) {
                return res.status(403).send('Forbidden image host');
            }
            const targetUrl = parsed.toString();

            const cached = getCachedImg(targetUrl);
            if (cached) {
                res.setHeader('Content-Type', cached.contentType);
                res.setHeader('Cache-Control', 'public, max-age=86400');
                return res.send(cached.buf);
            }

            if (imgInFlight.has(targetUrl)) {
                const shared = await imgInFlight.get(targetUrl);
                if (req.destroyed || res.writableEnded) return;
                if (shared) {
                    res.setHeader('Content-Type', shared.contentType);
                    res.setHeader('Cache-Control', 'public, max-age=86400');
                    return res.send(shared.buf);
                }
            }

            const upstream = await fetch(targetUrl, {
                headers: {
                    'User-Agent': USER_AGENT,
                    Referer: REFERER,
                },
                signal: controller.signal,
            });
            if (!upstream.ok) {
                return res.status(upstream.status).end();
            }

            const contentType = upstream.headers.get('content-type') || 'image/jpeg';
            const contentLength = Number(upstream.headers.get('content-length') || 0);
            res.setHeader('Content-Type', contentType);
            res.setHeader('Cache-Control', 'public, max-age=86400');

            // Small images (<= 512KB) are buffered & cached in LRU + deduplicated for instant repeat hits
            if (contentLength > 0 && contentLength <= IMG_CACHE_MAX_SINGLE) {
                const fetchPromise = (async () => {
                    const ab = await upstream.arrayBuffer();
                    const buf = Buffer.from(ab);
                    setCachedImg(targetUrl, buf, contentType);
                    return { buf, contentType };
                })();
                imgInFlight.set(targetUrl, fetchPromise);
                try {
                    const result = await fetchPromise;
                    if (!req.destroyed && !res.writableEnded) {
                        res.send(result.buf);
                    }
                } finally {
                    imgInFlight.delete(targetUrl);
                }
                return;
            }

            if (upstream.body) {
                nodeStream = Readable.fromWeb(upstream.body);
                nodeStream.on('error', () => {
                    if (!res.headersSent) res.status(502).end();
                    else if (!res.writableEnded) res.end();
                });
                nodeStream.pipe(res);
            } else {
                res.end();
            }
        } catch (err) {
            if (err?.name === 'AbortError') return;
            if (!res.headersSent) res.status(502).end();
        }
    });

    // 评论列表 (Comments)
    router.get('/comments', async (req, res) => {
        try {
            const oid = Number(req.query.oid || req.query.aid);
            if (!oid) {
                return res.status(400).json({ ok: false, error: 'Missing oid/aid' });
            }
            const pn = Math.max(1, Number(req.query.pn) || 1);
            const sort = req.query.sort === '0' ? 0 : 2; // 2=按热度, 0=按时间

            const json = await biliFetchJson(
                `https://api.bilibili.com/x/v2/reply?type=1&oid=${oid}&pn=${pn}&ps=20&sort=${sort}`,
            );
            if (json?.code !== 0) {
                throw new Error(json?.message || `Comments error ${json?.code}`);
            }

            const data = json.data || {};
            const mapReply = (r) => ({
                rpid: r.rpid,
                uname: r.member?.uname || '',
                avatar: (r.member?.avatar || '').replace(/^http:/, 'https:'),
                level: r.member?.level_info?.current_level || 0,
                message: r.content?.message || '',
                like: r.like || 0,
                ctime: r.ctime || 0,
                location: r.reply_control?.location || '',
                upLike: Boolean(r.up_action?.like),
                subReplies: Array.isArray(r.replies)
                    ? r.replies.slice(0, 3).map((sub) => ({
                        rpid: sub.rpid,
                        uname: sub.member?.uname || '',
                        message: sub.content?.message || '',
                        like: sub.like || 0,
                    }))
                    : [],
                subCount: r.rcount || 0,
            });

            const replies = (data.replies || []).map(mapReply);
            const topReplies = pn === 1 && Array.isArray(data.top_replies)
                ? data.top_replies.map((r) => ({ ...mapReply(r), isPinned: true }))
                : [];

            res.json({
                ok: true,
                total: data.page?.count || 0,
                replies: [...topReplies, ...replies],
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 扫码登录：生成二维码
    router.get('/login/qrcode', async (_req, res) => {
        try {
            const resp = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
                headers: { 'User-Agent': USER_AGENT, Referer: REFERER },
            });
            const json = await resp.json();
            if (json?.code !== 0 || !json?.data?.url) {
                throw new Error(json?.message || 'Failed to generate QR code');
            }
            res.json({
                ok: true,
                url: json.data.url,
                qrcode_key: json.data.qrcode_key,
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 扫码登录：轮询状态
    router.get('/login/poll', async (req, res) => {
        try {
            const key = String(req.query.qrcode_key || '').trim();
            if (!key) return res.status(400).json({ ok: false, error: 'Missing qrcode_key' });

            const resp = await fetch(
                `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`,
                { headers: { 'User-Agent': USER_AGENT, Referer: REFERER } },
            );
            const json = await resp.json();
            const d = json?.data || {};
            if (d.code === 0) {
                let sessdata = '';
                const setCookies = typeof resp.headers.getSetCookie === 'function'
                    ? resp.headers.getSetCookie()
                    : [resp.headers.get('set-cookie') || ''];
                for (const c of setCookies) {
                    const m = c.match(/SESSDATA=([^;]+)/);
                    if (m) {
                        sessdata = decodeURIComponent(m[1]);
                        break;
                    }
                }
                if (!sessdata && d.url) {
                    try {
                        const parsed = new URL(d.url);
                        sessdata = parsed.searchParams.get('SESSDATA') || '';
                    } catch { /* ignore */ }
                }
                if (sessdata) {
                    userSessdata = sessdata;
                    wbiCache = { mixinKey: '', expiresAt: 0 };
                    playUrlCache.clear();
                }
                return res.json({
                    ok: true,
                    code: 0,
                    status: 'success',
                    sessdata,
                });
            }
            res.json({
                ok: true,
                code: d.code,
                status: d.code === 86101 ? 'waiting' : d.code === 86090 ? 'scanned' : d.code === 86038 ? 'expired' : 'other',
                message: d.message || '',
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 登录状态查询
    router.get('/login/status', async (_req, res) => {
        try {
            const json = await biliFetchJson('https://api.bilibili.com/x/web-interface/nav');
            const d = json?.data || {};
            res.json({
                ok: true,
                isLogin: Boolean(d.isLogin),
                uname: d.uname || '',
                face: (d.face || '').replace(/^http:/, 'https:'),
                mid: d.mid || 0,
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 退出登录
    router.post('/login/logout', (_req, res) => {
        userSessdata = '';
        wbiCache = { mixinKey: '', expiresAt: 0 };
        playUrlCache.clear();
        res.json({ ok: true });
    });

    // 相关推荐视频
    router.get('/related', async (req, res) => {
        try {
            const bvid = String(req.query.bvid || '').trim();
            if (!/^BV[0-9A-Za-z]+$/.test(bvid)) {
                return res.json({ ok: true, items: [] });
            }
            const json = await biliFetchJson(`https://api.bilibili.com/x/web-interface/archive/related?bvid=${encodeURIComponent(bvid)}`);
            const items = (json?.data || []).slice(0, 12).map(normalizeVideoItem);
            res.json({ ok: true, items });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 我的收藏夹列表
    router.get('/fav/folders', async (_req, res) => {
        try {
            const nav = await biliFetchJson('https://api.bilibili.com/x/web-interface/nav');
            const mid = nav?.data?.mid;
            if (!mid) return res.status(401).json({ ok: false, error: '请先登录 B 站账号' });
            const json = await biliFetchJson(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${mid}`);
            if (json?.code !== 0) throw new Error(json?.message || '获取收藏夹失败');
            const folders = (json?.data?.list || []).map((f) => ({
                id: f.id,
                title: f.title,
                count: f.media_count || 0,
            }));
            res.json({ ok: true, folders });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 收藏夹内容
    router.get('/fav/list', async (req, res) => {
        try {
            const mediaId = Number(req.query.media_id);
            const page = Math.max(1, Number(req.query.page) || 1);
            if (!mediaId) return res.status(400).json({ ok: false, error: 'Missing media_id' });
            const json = await biliFetchJson(`https://api.bilibili.com/x/v3/fav/resource/list?media_id=${mediaId}&pn=${page}&ps=20&platform=web`);
            if (json?.code !== 0) throw new Error(json?.message || '获取收藏内容失败');
            const items = (json?.data?.medias || [])
                .filter((m) => m.bvid && m.attr !== 9)
                .map((m) => ({
                    bvid: m.bvid,
                    aid: m.id,
                    title: m.title,
                    pic: (m.cover || '').replace(/^http:/, 'https:'),
                    author: m.upper?.name || '',
                    duration: formatDuration(m.duration),
                    play: m.cnt_info?.play || 0,
                }));
            res.json({ ok: true, items, hasMore: Boolean(json?.data?.has_more) });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 稍后再看
    router.get('/toview', async (_req, res) => {
        try {
            const json = await biliFetchJson('https://api.bilibili.com/x/v2/history/toview/web');
            if (json?.code === -101) return res.status(401).json({ ok: false, error: '请先登录 B 站账号' });
            if (json?.code !== 0) throw new Error(json?.message || '获取稍后再看失败');
            const items = (json?.data?.list || [])
                .filter((it) => it.bvid)
                .map(normalizeVideoItem);
            res.json({ ok: true, items });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 观看历史
    router.get('/history', async (req, res) => {
        try {
            const max = Number(req.query.max) || 0;
            const viewAt = Number(req.query.view_at) || 0;
            const json = await biliFetchJson(`https://api.bilibili.com/x/web-interface/history/cursor?max=${max}&view_at=${viewAt}&ps=20&business=archive`);
            if (json?.code === -101) return res.status(401).json({ ok: false, error: '请先登录 B 站账号' });
            if (json?.code !== 0) throw new Error(json?.message || '获取观看历史失败');
            const items = (json?.data?.list || [])
                .filter((it) => it.history?.bvid)
                .map((it) => ({
                    itemType: 'history',
                    bvid: it.history.bvid,
                    aid: it.history.oid || 0,
                    title: it.title,
                    pic: (it.cover || '').replace(/^http:/, 'https:'),
                    author: it.author_name || '',
                    duration: formatDuration(it.duration),
                    play: it.stat?.view || 0,
                    progressText: it.progress > 0 ? `看到 ${formatDuration(it.progress)}` : '已看',
                }));
            res.json({
                ok: true,
                items,
                cursor: json?.data?.cursor || { max: 0, view_at: 0 },
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 视频 / 番剧弹幕列表
    router.get('/danmaku', async (req, res) => {
        try {
            const cid = Number(req.query.cid);
            if (!cid) return res.status(400).json({ ok: false, error: 'Missing cid' });

            await ensureBuvid();
            const headers = { 'User-Agent': USER_AGENT, Referer: REFERER };
            const cookie = buildCookieHeader();
            if (cookie) headers.Cookie = cookie;

            const resp = await fetch(`https://comment.bilibili.com/${cid}.xml`, { headers });
            if (!resp.ok) throw new Error(`Danmaku HTTP ${resp.status}`);
            const xml = await resp.text();

            const list = [];
            const re = /<d p="([^"]+)">([^<]*)<\/d>/g;
            let m;
            while ((m = re.exec(xml)) !== null) {
                const attrs = m[1].split(',');
                const time = Number(attrs[0]) || 0;
                const mode = Number(attrs[1]) || 1;
                const colorInt = Number(attrs[3]) || 16777215;
                const text = decodeXmlEntities(m[2]).trim();
                if (text) {
                    list.push({
                        time,
                        mode,
                        color: `#${colorInt.toString(16).padStart(6, '0')}`,
                        text,
                    });
                }
            }
            list.sort((a, b) => a.time - b.time);
            res.json({ ok: true, list: list.slice(0, 2000) });
        } catch (err) {
            res.status(502).json({ ok: false, error: err.message });
        }
    });

    // 直播实时弹幕 SSE 流
    router.get('/live/danmaku', async (req, res) => {
        const roomId = Number(req.query.room_id);
        if (!roomId) return res.status(400).end();

        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        let closeWs = null;
        let closed = false;
        req.on('close', () => {
            closed = true;
            if (closeWs) closeWs();
        });

        const sendEvent = (item) => {
            if (closed) return;
            res.write(`data: ${JSON.stringify(item)}\n\n`);
        };

        try {
            try {
                const hist = await biliFetchJson(`https://api.live.bilibili.com/xlive/web-room/v1/dM/gethistory?roomid=${roomId}`);
                const recent = hist?.data?.room || [];
                for (const r of recent.slice(-10)) {
                    if (r.text) sendEvent({ text: r.text, uname: r.nickname || '', color: '#ffffff' });
                }
            } catch { /* ignore */ }

            let host = 'broadcastlv.chat.bilibili.com';
            let port = 2245;
            let token = '';
            let uid = 0;

            try {
                const nav = await biliFetchJson('https://api.bilibili.com/x/web-interface/nav');
                uid = Number(nav?.data?.mid) || 0;
            } catch { /* ignore */ }

            try {
                const q = await signWbiParams({ id: roomId, type: 0 });
                const dmInfo = await biliFetchJson(`https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${q}`);
                if (dmInfo?.code === 0 && dmInfo?.data) {
                    token = dmInfo.data.token || '';
                    const h = dmInfo.data.host_list?.[0];
                    if (h?.host && h?.wss_port) {
                        host = h.host;
                        port = Number(h.wss_port);
                    }
                }
            } catch { /* fallback to default host */ }

            if (!closed) {
                closeWs = connectLiveDanmuWs({
                    host,
                    port,
                    roomId,
                    uid,
                    token,
                    onDanmu: sendEvent,
                    onError: () => {},
                });
            }
        } catch {
            if (!closed) res.end();
        }
    });
}
