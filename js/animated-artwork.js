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

const EDITORIAL_CACHE_KEY = 'yuke-editorial-cache-v1';
const TOKEN_CACHE_KEY = 'yuke-amp-token-v1';
const TOKEN_BOOTSTRAP_URL = 'https://music.apple.com/us/album/1693323844';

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
    ) || results.find(r => normalizeName(r.collectionName) === wanted) || results[0];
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
                url = editorial?.motionSquareVideo1x1?.video
                    || editorial?.motionDetailSquare?.video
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
