//js/animated-artwork.js
// Animated artwork resolvers:
// - TIDAL videoCover UUID -> resources.tidal.com/videos/{uuid}/{size}.mp4
// - Apple editorialVideo -> AMP catalog, bootstrapping the public Apple Music web token
// - Cross-catalog fallback: Apple album ISRCs -> ISRC resolver -> TIDAL videoCover
// Best-effort: when Apple's undocumented web token bootstrap is CORS-blocked, static art remains.

export function tidalVideoCoverUrl(videoCoverUuid, size = 1280) {
    if (!videoCoverUuid) return null;
    if (/^https?:\/\//i.test(String(videoCoverUuid))) return String(videoCoverUuid);
    return `https://resources.tidal.com/videos/${String(videoCoverUuid).replace(/-/g, '/')}/${size}x${size}.mp4`;
}

function normalizeName(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const EDITORIAL_CACHE_KEY = 'yuke-editorial-cache-v2';
const TOKEN_CACHE_KEY = 'yuke-amp-token-v1';
const TOKEN_BOOTSTRAP_URL = 'https://music.apple.com/us/browse';
const ISRC_RESOLVER_BASE = 'https://isrc.xander12.workers.dev/resolve/';

function readJson(key) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
    } catch { return null; }
}
function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

async function getAmpWebToken() {
    const cached = readJson(TOKEN_CACHE_KEY);
    if (cached?.token && cached.exp && Date.now() / 1000 < cached.exp - 60) return cached.token;

    const pageText = await (await fetch(TOKEN_BOOTSTRAP_URL)).text();
    const scriptMatch = pageText.match(/crossorigin\s+src=["'](\/assets\/index[^"']+\.js[^"']*)["']/i)
        || pageText.match(/src=["'](\/assets\/index[^"']+\.js[^"']*)["']/i);
    if (!scriptMatch?.[1]) throw new Error('Apple Music bundle not found');
    const jsText = await (await fetch(`https://music.apple.com${scriptMatch[1]}`)).text();

    const fluidToken = jsText.match(/(eyJ(?:hbGc|0eXAi)[^"']+)\s*["']/);
    if (fluidToken?.[1]) {
        try {
            const token = fluidToken[1];
            const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
            if (payload.iss === 'AMPWebPlay') {
                writeJson(TOKEN_CACHE_KEY, { token, exp: payload.exp || 0 });
                return token;
            }
        } catch {}
    }

    const jwt = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
    for (const match of jsText.matchAll(jwt)) {
        try {
            const token = match[0];
            const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
            if (payload.iss === 'AMPWebPlay') {
                writeJson(TOKEN_CACHE_KEY, { token, exp: payload.exp || 0 });
                return token;
            }
        } catch {}
    }
    throw new Error('Apple Music AMP web token not found');
}

async function appleApiJson(url) {
    const request = async token => fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Origin: 'https://music.apple.com' }
    });
    let token = await getAmpWebToken();
    let response = await request(token);
    if (response.status === 401) {
        localStorage.removeItem(TOKEN_CACHE_KEY);
        token = await getAmpWebToken();
        response = await request(token);
    }
    if (!response.ok) return null;
    return response.json();
}

function editorialUrl(editorialVideo, artist = false) {
    if (!editorialVideo) return null;
    const candidates = artist
        ? [editorialVideo.motionArtistSquare1x1, editorialVideo.motionSquareVideo1x1, editorialVideo.motionDetailSquare]
        : [editorialVideo.motionDetailSquare, editorialVideo.motionSquareVideo1x1];
    for (const candidate of candidates) {
        const video = candidate?.video || candidate?.videoUrl || candidate?.url;
        if (typeof video === 'string' && /^https:\/\//i.test(video)) return video;
    }
    return null;
}

async function findAppleAlbumId(artistName, albumTitle) {
    const query = encodeURIComponent(`${artistName || ''} ${albumTitle || ''}`.trim());
    const response = await fetch(`https://itunes.apple.com/search?term=${query}&entity=album&limit=8`);
    if (!response.ok) return null;
    const results = (await response.json())?.results || [];
    const wanted = normalizeName(albumTitle);
    const artist = normalizeName(artistName);
    const match = results.find(item => normalizeName(item.collectionName) === wanted
        && (!artist || normalizeName(item.artistName) === artist))
        || results.find(item => normalizeName(item.collectionName) === wanted);
    return match?.collectionId || null;
}

async function findAppleArtistId(artistName) {
    if (!artistName) return null;
    const response = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=musicArtist&limit=8`);
    if (!response.ok) return null;
    const results = (await response.json())?.results || [];
    const wanted = normalizeName(artistName);
    const match = results.find(item => normalizeName(item.artistName) === wanted) || results[0];
    return match?.artistId || null;
}

export async function resolveAppleEditorialVideo(artistName, albumTitle) {
    if (!albumTitle) return null;
    const cacheKey = `album:${normalizeName(artistName)}|${normalizeName(albumTitle)}`;
    const cache = readJson(EDITORIAL_CACHE_KEY) || {};
    const cached = cache[cacheKey];
    if (cached && cached.exp > Date.now()) return cached.url || null;
    let url = null;
    try {
        const id = await findAppleAlbumId(artistName, albumTitle);
        if (id) {
            const payload = await appleApiJson(`https://amp-api.music.apple.com/v1/catalog/us/albums/${id}?extend=editorialVideo`);
            url = editorialUrl(payload?.data?.[0]?.attributes?.editorialVideo, false);
        }
    } catch {}
    cache[cacheKey] = { url, exp: Date.now() + 6 * 60 * 60 * 1000 };
    const keys = Object.keys(cache);
    if (keys.length > 100) delete cache[keys[0]];
    writeJson(EDITORIAL_CACHE_KEY, cache);
    return url;
}

export async function resolveAppleArtistEditorialVideo(artistName) {
    if (!artistName) return null;
    const cacheKey = `artist:${normalizeName(artistName)}`;
    const cache = readJson(EDITORIAL_CACHE_KEY) || {};
    const cached = cache[cacheKey];
    if (cached && cached.exp > Date.now()) return cached.url || null;
    let url = null;
    try {
        const id = await findAppleArtistId(artistName);
        if (id) {
            const payload = await appleApiJson(`https://amp-api.music.apple.com/v1/catalog/us/artists/${id}?extend=editorialVideo`);
            url = editorialUrl(payload?.data?.[0]?.attributes?.editorialVideo, true);
        }
    } catch {}
    cache[cacheKey] = { url, exp: Date.now() + 6 * 60 * 60 * 1000 };
    const keys = Object.keys(cache);
    if (keys.length > 100) delete cache[keys[0]];
    writeJson(EDITORIAL_CACHE_KEY, cache);
    return url;
}

async function tidalAnimatedForIsrcs(isrcs, tidalBase) {
    if (!tidalBase || !isrcs?.length) return null;
    const candidateIds = [];
    for (const isrc of isrcs.slice(0, 3)) {
        try {
            const response = await fetch(`${ISRC_RESOLVER_BASE}${encodeURIComponent(isrc)}`);
            if (!response.ok) continue;
            const matches = (await response.json())?.tidal?.matches || [];
            for (const match of matches.slice(0, 3)) {
                if (match?.id != null && !candidateIds.includes(String(match.id))) candidateIds.push(String(match.id));
            }
        } catch {}
    }
    for (let start = 0; start < candidateIds.length; start += 3) {
        const urls = await Promise.all(candidateIds.slice(start, start + 3).map(async id => {
            try {
                const response = await fetch(`${tidalBase}/info/?id=${encodeURIComponent(id)}`);
                if (!response.ok) return null;
                let root = await response.json();
                for (let i = 0; i < 3 && root && typeof root === 'object' && 'data' in root; i++) root = root.data;
                const cover = root?.album?.videoCover || root?.videoCover;
                return cover ? tidalVideoCoverUrl(cover) : null;
            } catch { return null; }
        }));
        const found = urls.find(Boolean);
        if (found) return found;
    }
    return null;
}

export async function resolveAnimatedArtwork({ album, tracks, tidalBase } = {}) {
    if (!album) return null;
    if (album.videoCover) return tidalVideoCoverUrl(album.videoCover);
    const artistName = album.artist?.name || album.artists?.[0]?.name || '';
    const cacheKey = `animated-album:${normalizeName(artistName)}|${normalizeName(album.title)}`;
    const cache = readJson(EDITORIAL_CACHE_KEY) || {};
    const cached = cache[cacheKey];
    if (cached && cached.exp > Date.now()) return cached.url || null;

    let url = await resolveAppleEditorialVideo(artistName, album.title).catch(() => null);
    if (!url) {
        const isrcs = [...new Set((tracks || []).map(track => track.isrc).filter(Boolean))];
        url = await tidalAnimatedForIsrcs(isrcs, tidalBase).catch(() => null);
    }
    cache[cacheKey] = { url, exp: Date.now() + 30 * 60 * 1000 };
    const keys = Object.keys(cache);
    if (keys.length > 100) delete cache[keys[0]];
    writeJson(EDITORIAL_CACHE_KEY, cache);
    return url;
}

export async function resolveArtistAnimatedArtwork({ artist, tidalBase } = {}) {
    if (!artist) return null;
    if (artist.videoCover) return tidalVideoCoverUrl(artist.videoCover);
    const url = await resolveAppleArtistEditorialVideo(artist.name).catch(() => null);
    if (url) return url;
    // If Apple editorialVideo is unavailable/CORS-blocked, use the artist's
    // top-track ISRCs to discover a TIDAL videoCover (fluid.8spine strategy).
    const isrcs = [...new Set((artist.tracks || []).map(track => track.isrc).filter(Boolean))];
    return tidalAnimatedForIsrcs(isrcs, tidalBase).catch(() => null);
}

export async function playAnimatedArtwork(videoEl, url) {
    if (!videoEl || !url) return false;
    stopAnimatedArtwork(videoEl, { keepHidden: false });
    videoEl.hidden = false;
    videoEl.muted = true;
    videoEl.loop = true;
    videoEl.playsInline = true;
    videoEl.setAttribute('playsinline', '');
    const isHls = /\.m3u8(\?|$)/i.test(url);
    try {
        if (isHls && !videoEl.canPlayType('application/vnd.apple.mpegurl') && window.shaka?.Player?.isBrowserSupported?.()) {
            if (!videoEl._shaka) videoEl._shaka = new window.shaka.Player();
            await videoEl._shaka.attach(videoEl);
            await videoEl._shaka.load(url);
        } else {
            if (videoEl._shaka) {
                try { await videoEl._shaka.unload(); } catch {}
                try { await videoEl._shaka.detach(); } catch {}
            }
            videoEl.src = url;
            videoEl.load();
        }
        await videoEl.play();
        return true;
    } catch {
        stopAnimatedArtwork(videoEl);
        return false;
    }
}

export function stopAnimatedArtwork(videoEl, { keepHidden = true } = {}) {
    if (!videoEl) return;
    try { videoEl.pause(); } catch {}
    if (videoEl._shaka) {
        try { videoEl._shaka.unload(); } catch {}
        try { videoEl._shaka.detach(); } catch {}
    }
    videoEl.removeAttribute('src');
    try { videoEl.load(); } catch {}
    if (keepHidden) videoEl.hidden = true;
}
