//js/animated-artwork.js
// Animated album artwork:
// - TIDAL: album.videoCover is a UUID; the loopable MP4 lives at
//   https://resources.tidal.com/videos/{uuid-slashes}/{size}x{size}.mp4
// - Apple Music: editorialVideo motion artwork, resolved the same way
//   as coverpy (matteing/coverpy): scrape the AMP web token from the
//   music.apple.com bundle, then query amp-api with
//   ?extend=editorialVideo. Best-effort: Apple sends no CORS headers for
//   the bootstrap from browsers, so this silently resolves to null where
//   fetch is blocked and the static artwork is used.

export function tidalVideoCoverUrl(videoCoverUuid, size = 1280) {
    if (!videoCoverUuid) return null;
    const path = String(videoCoverUuid).replace(/-/g, '/');
    return `https://resources.tidal.com/videos/${path}/${size}x${size}.mp4`;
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
    } catch {
        return null;
    }
}

function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

async function getAmpWebToken() {
    const cached = readJson(TOKEN_CACHE_KEY);
    if (cached?.token && cached.exp && Date.now() / 1000 < cached.exp - 60) {
        return cached.token;
    }

    const pageText = await (await fetch(TOKEN_BOOTSTRAP_URL)).text();
    const scriptIndex = pageText.indexOf('/assets/index');
    if (scriptIndex < 0) throw new Error('Apple Music bundle not found');
    const scriptPath = pageText.slice(scriptIndex, pageText.indexOf('"', scriptIndex));
    const jsText = await (await fetch(`https://music.apple.com${scriptPath}`)).text();

    // fluid.8spine pattern first (token immediately followed by a quote),
    // then the generic JWT scan filtered by iss === 'AMPWebPlay'.
    const fluidMatch = jsText.match(/eyJ(?:hbGc|0eXAi)[^"]+"/);
    if (fluidMatch) {
        const token = fluidMatch[0].replace(/"$/, '');
        try {
            const payloadPart = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            const payload = JSON.parse(atob(payloadPart));
            if (payload.iss === 'AMPWebPlay') {
                writeJson(TOKEN_CACHE_KEY, { token, exp: payload.exp || 0 });
                return token;
            }
        } catch {}
    }

    const tokenPattern = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
    for (const match of jsText.matchAll(tokenPattern)) {
        const token = match[0];
        try {
            const payloadPart = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            const payload = JSON.parse(atob(payloadPart));
            if (payload.iss === 'AMPWebPlay') {
                writeJson(TOKEN_CACHE_KEY, { token, exp: payload.exp || 0 });
                return token;
            }
        } catch {}
    }
    throw new Error('AMP web token not found');
}

async function findAppleAlbumId(artistName, albumTitle) {
    const query = encodeURIComponent(`${artistName} ${albumTitle}`.trim());
    const response = await fetch(`https://itunes.apple.com/search?term=${query}&entity=album&limit=5`);
    if (!response.ok) return null;
    const data = await response.json();
    const results = data?.results || [];
    const wanted = normalizeName(albumTitle);
    const wantedArtist = normalizeName(artistName);
    const match = results.find(r =>
        normalizeName(r.collectionName) === wanted &&
        (!wantedArtist || normalizeName(r.artistName) === wantedArtist)
    ) || results.find(r => normalizeName(r.collectionName) === wanted) || null;
    return match?.collectionId || null;
}

// Returns an HLS URL for Apple motion artwork, or null. Cached per album.
export async function resolveAppleEditorialVideo(artistName, albumTitle) {
    if (!albumTitle) return null;
    const cacheKey = `${normalizeName(artistName)}|${normalizeName(albumTitle)}`;
    const cache = readJson(EDITORIAL_CACHE_KEY) || {};
    const cached = cache[cacheKey];
    if (cached && cached.exp > Date.now()) return cached.url || null;

    let url = null;
    try {
        const albumId = await findAppleAlbumId(artistName, albumTitle);
        if (albumId) {
            const token = await getAmpWebToken();
            const response = await fetch(
                `https://amp-api.music.apple.com/v1/catalog/us/albums/${albumId}?extend=editorialVideo`,
                { headers: { Authorization: `Bearer ${token}` } }
            );
            if (response.ok) {
                const payload = await response.json();
                const editorial = payload?.data?.[0]?.attributes?.editorialVideo;
                url = editorial?.motionDetailSquare?.video
                    || editorial?.motionSquareVideo1x1?.video
                    || null;
            }
        }
    } catch {
        url = null;
    }

    cache[cacheKey] = { url, exp: Date.now() + 6 * 60 * 60 * 1000 };
    // keep the cache bounded
    const keys = Object.keys(cache);
    if (keys.length > 60) delete cache[keys[0]];
    writeJson(EDITORIAL_CACHE_KEY, cache);
    return url;
}

// Play an animated artwork URL (MP4 or HLS) into a <video> element.
// Returns true when playback started on the element.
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

// ISRC-matched TIDAL fallback (the fluid.8spine flow): resolve track
// ISRCs to TIDAL track ids via the ISRC resolver worker, then read each
// candidate's videoCover from the configured TIDAL instance /info/.
async function tidalAnimatedForIsrcs(isrcs, tidalBase) {
    if (!tidalBase || !isrcs?.length) return null;

    const candidateIds = [];
    for (const isrc of isrcs.slice(0, 3)) {
        try {
            const response = await fetch(`${ISRC_RESOLVER_BASE}${encodeURIComponent(isrc)}`);
            if (!response.ok) continue;
            const payload = await response.json();
            const matches = payload?.tidal?.matches || [];
            for (const match of matches.slice(0, 3)) {
                if (match?.id !== undefined && match.id !== null && !candidateIds.includes(String(match.id))) {
                    candidateIds.push(String(match.id));
                }
            }
        } catch {}
    }

    for (let start = 0; start < candidateIds.length; start += 3) {
        const batch = candidateIds.slice(start, start + 3);
        const urls = await Promise.all(batch.map(async (trackId) => {
            try {
                const response = await fetch(`${tidalBase}/info/?id=${encodeURIComponent(trackId)}`);
                if (!response.ok) return null;
                const json = await response.json();
                let root = json;
                for (let i = 0; i < 3 && root && typeof root === 'object' && 'data' in root; i++) root = root.data;
                const uuid = root?.album?.videoCover || root?.videoCover || null;
                return uuid ? tidalVideoCoverUrl(uuid) : null;
            } catch {
                return null;
            }
        }));
        const found = urls.find(Boolean);
        if (found) return found;
    }
    return null;
}

// Unified resolver: TIDAL videoCover first, then Apple editorialVideo,
// then ISRC-matched TIDAL animated artwork (for Deezer/Apple albums).
// Results are cached per album for 30 minutes.
export async function resolveAnimatedArtwork({ album, tracks, tidalBase } = {}) {
    if (!album) return null;

    if (album.videoCover) {
        return tidalVideoCoverUrl(album.videoCover);
    }

    const artistName = album.artist?.name || album.artists?.[0]?.name || '';
    const cacheKey = `anim:${normalizeName(artistName)}|${normalizeName(album.title)}`;
    const cache = readJson(EDITORIAL_CACHE_KEY) || {};
    const cached = cache[cacheKey];
    if (cached && cached.exp > Date.now()) return cached.url || null;

    let url = await resolveAppleEditorialVideo(artistName, album.title).catch(() => null);

    if (!url) {
        const isrcs = [...new Set((tracks || []).map(t => t.isrc).filter(Boolean))];
        if (isrcs.length) {
            url = await tidalAnimatedForIsrcs(isrcs, tidalBase).catch(() => null);
        }
    }

    cache[cacheKey] = { url, exp: Date.now() + 30 * 60 * 1000 };
    const keys = Object.keys(cache);
    if (keys.length > 80) delete cache[keys[0]];
    writeJson(EDITORIAL_CACHE_KEY, cache);
    return url;
}
