//js/deezer.js
// Client + normalizers for a cfw-deezer-api worker (see
// https://github.com/alx12-fl/cfw-deezer-api).
//
// Playback contract: the playable URL is the `streamUrl` field returned by
// the track-detail endpoints (GET /v2/tracks/{id}, also resolved on
// GET /v1/tracks/{id}). This client NEVER constructs /streamz/ URLs - it
// plays the returned streamUrl as-is.
//
// Deezer entities are mapped onto the same shapes the TIDAL UI already
// renders, with ids prefixed `deezer:` so routing/playback can tell the
// sources apart, and `source: 'deezer'` on every normalized object.

export const DEEZER_PREFIX = 'deezer:';

export function isDeezerId(id) {
    return typeof id === 'string' && id.startsWith(DEEZER_PREFIX);
}

export function deezerRawId(id) {
    return isDeezerId(id) ? id.slice(DEEZER_PREFIX.length) : id;
}

function prefixed(ref) {
    if (!ref || ref.id === undefined || ref.id === null) return ref;
    return { ...ref, id: `${DEEZER_PREFIX}${ref.id}` };
}

export function normalizeDeezerTrack(track) {
    if (!track) return track;
    const artists = Array.isArray(track.artists) ? track.artists.map(prefixed) : [];
    return {
        ...track,
        id: `${DEEZER_PREFIX}${track.id}`,
        source: 'deezer',
        title: track.title,
        duration: track.duration,
        explicit: track.explicit ?? false,
        isrc: track.isrc || null,
        trackNumber: track.trackNumber ?? null,
        discNumber: track.diskNumber ?? track.discNumber ?? null,
        artist: artists[0] || { name: 'Unknown Artist' },
        artists,
        album: track.album
            ? {
                id: `${DEEZER_PREFIX}${track.album.id}`,
                title: track.album.title,
                cover: track.album.cover || null
            }
            : null,
        // covers are full URLs on Deezer; audioQuality is not reported
        audioQuality: track.audioQuality || null
    };
}

export function normalizeDeezerAlbum(album) {
    if (!album) return album;
    const artists = Array.isArray(album.artists) ? album.artists.map(prefixed) : [];
    return {
        ...album,
        id: `${DEEZER_PREFIX}${album.id}`,
        source: 'deezer',
        title: album.title,
        cover: album.cover || null,
        releaseDate: album.releaseDate || null,
        numberOfTracks: album.numberOfTracks ?? album.tracksCount ?? null,
        type: album.type || null,
        explicit: album.explicit ?? false,
        artist: artists[0] || { name: 'Unknown Artist' },
        artists
    };
}

export function normalizeDeezerArtist(artist) {
    if (!artist) return artist;
    return {
        ...artist,
        id: `${DEEZER_PREFIX}${artist.id}`,
        source: 'deezer',
        name: artist.name,
        picture: artist.picture || null
    };
}

export function normalizeDeezerPlaylist(playlist) {
    if (!playlist) return playlist;
    const id = `${DEEZER_PREFIX}${playlist.id}`;
    return {
        ...playlist,
        id,
        uuid: id,
        source: 'deezer',
        title: playlist.title,
        description: playlist.description || null,
        picture: playlist.picture || null,
        squareImage: playlist.squareImage || playlist.picture || null,
        image: playlist.image || playlist.picture || null,
        numberOfTracks: playlist.numberOfTracks ?? playlist.trackCount ?? null
    };
}

async function deezerFetch(base, path, options = {}) {
    const url = `${base}${path}`;
    const response = await fetch(url, { signal: options.signal });
    if (!response.ok) {
        const error = new Error(`Deezer request failed with status ${response.status} (${path})`);
        error.status = response.status;
        throw error;
    }
    return response.json();
}

function section(items) {
    return {
        items: items || [],
        limit: (items || []).length,
        offset: 0,
        totalNumberOfItems: (items || []).length
    };
}

const SEARCH_TYPES = {
    tracks: 'track',
    albums: 'album',
    artists: 'artist',
    playlists: 'playlist'
};

const NORMALIZERS = {
    tracks: normalizeDeezerTrack,
    albums: normalizeDeezerAlbum,
    artists: normalizeDeezerArtist,
    playlists: normalizeDeezerPlaylist
};

export async function searchDeezer(base, kind, query, options = {}) {
    const type = SEARCH_TYPES[kind];
    let data;
    try {
        data = await deezerFetch(
            base,
            `/v2/search?q=${encodeURIComponent(query)}&type=${type}&limit=25`,
            options
        );
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        // Pipe (v2) is aggressively rate-limited; the gw-light (v1)
        // search goes through a different upstream path - try it next.
        data = await deezerFetch(
            base,
            `/v1/search?q=${encodeURIComponent(query)}&type=${type}&limit=25`,
            options
        );
    }
    const rawItems = data?.data?.[kind] || [];
    return section(rawItems.map(NORMALIZERS[kind]));
}

// One Deezer request returns all four catalog sections. Prefer this when
// rendering the unified search page to avoid four concurrent requests
// tripping upstream rate limits.
export async function searchDeezerAll(base, query, options = {}) {
    let payload;
    try {
        payload = await deezerFetch(base, `/v2/search?q=${encodeURIComponent(query)}&type=all&limit=25`, options);
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        payload = await deezerFetch(base, `/v1/search?q=${encodeURIComponent(query)}&type=all&limit=25`, options);
    }
    const data = payload?.data || {};
    return Object.fromEntries(Object.keys(NORMALIZERS).map(kind => [
        kind,
        section((data[kind] || []).map(NORMALIZERS[kind]))
    ]));
}

export async function getDeezerAlbum(base, rawId, options = {}) {
    const [albumJson, tracksJson] = await Promise.all([
        deezerFetch(base, `/v2/albums/${rawId}`, options),
        deezerFetch(base, `/v2/albums/${rawId}/tracks?limit=100`, options)
    ]);
    const album = normalizeDeezerAlbum(albumJson?.data || albumJson);
    const tracks = (tracksJson?.data || []).map(normalizeDeezerTrack);
    // keep the album cover on each track in sync with the album artwork
    for (const track of tracks) {
        if (track.album && album) track.album.cover = album.cover;
    }
    return { album, tracks };
}

export async function getDeezerArtist(base, rawId, options = {}) {
    const [artistJson, topJson, albumsJson] = await Promise.all([
        deezerFetch(base, `/v2/artists/${rawId}`, options),
        deezerFetch(base, `/v2/artists/${rawId}/top-tracks?limit=15`, options).catch(() => ({ data: [] })),
        deezerFetch(base, `/v2/artists/${rawId}/albums?limit=50`, options).catch(() => ({ data: [] }))
    ]);
    const artist = normalizeDeezerArtist(artistJson?.data || artistJson);
    const tracks = (topJson?.data || []).map(normalizeDeezerTrack);
    const albums = (albumsJson?.data || []).map(normalizeDeezerAlbum);
    const eps = albums.filter(a => a.type === 'EP' || a.type === 'SINGLE' || (a.numberOfTracks !== null && a.numberOfTracks < 7));
    return {
        ...artist,
        albums: albums.filter(a => !eps.includes(a)),
        eps,
        tracks
    };
}

export async function getDeezerPlaylist(base, rawId, options = {}) {
    const [playlistJson, tracksJson] = await Promise.all([
        deezerFetch(base, `/v2/playlists/${rawId}`, options),
        deezerFetch(base, `/v2/playlists/${rawId}/tracks?limit=100`, options)
    ]);
    const playlist = normalizeDeezerPlaylist(playlistJson?.data || playlistJson);
    const tracks = (tracksJson?.data || []).map(normalizeDeezerTrack);
    return { playlist, tracks };
}

// Track detail with its playable streamUrl. Tries the v2 (Pipe) endpoint
// first, then the v1 (gw-light) one; whichever returns a streamUrl wins.
// Deliberately no /streamz/ fallback - the streamUrl is used as returned.
export async function getDeezerTrackDetail(base, rawId, options = {}) {
    let detail = null;
    let lastError = null;

    for (const version of ['v2', 'v1']) {
        try {
            const json = await deezerFetch(base, `/${version}/tracks/${rawId}`, options);
            const data = json?.data || json;
            if (data && (data.id !== undefined || data.title)) {
                detail = data;
                if (data.streamUrl) break;
            }
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            lastError = error;
        }
    }

    if (!detail) throw lastError || new Error(`Deezer track ${rawId} not found`);

    return {
        track: normalizeDeezerTrack(detail),
        streamUrl: detail.streamUrl || null
    };
}

// Resolve a playable Deezer track for metadata coming from the other
// source: exact ISRC search first, then "<title> <artist>".
export async function findDeezerStreamUrl(base, meta = {}, options = {}) {
    const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const resolve = async (track) => {
        if (!track) return null;
        const detail = await getDeezerTrackDetail(base, deezerRawId(track.id), options);
        return detail.streamUrl ? { streamUrl: detail.streamUrl, track: detail.track } : null;
    };

    if (meta.isrc) {
        try {
            const byIsrc = await searchDeezer(base, 'tracks', meta.isrc, options);
            // Verify exact ISRC: some search backends ignore the ISRC query
            // and return unrelated popular tracks.
            const exact = byIsrc.items.find(track =>
                String(track.isrc || '').replace(/[\s-]/g, '').toUpperCase() ===
                String(meta.isrc).replace(/[\s-]/g, '').toUpperCase()
            );
            if (exact) {
                const result = await resolve(exact);
                if (result) return result;
            }
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
        }
    }

    const title = meta.title || '';
    const artist = meta.artistName || meta.artist?.name || '';
    if (!title && !artist) return null;
    try {
        const results = await searchDeezer(base, 'tracks', `${title} ${artist}`.trim(), options);
        const wantedTitle = normalize(title);
        const wantedArtist = normalize(artist);
        const candidates = results.items || [];
        const match = candidates.find(track => {
            const titleMatches = !wantedTitle || normalize(track.title) === wantedTitle;
            const artists = (track.artists || []).map(a => normalize(a.name)).join(' ');
            const artistMatches = !wantedArtist || artists.includes(wantedArtist) || wantedArtist.includes(artists);
            const durationMatches = !meta.duration || !track.duration || Math.abs(meta.duration - track.duration) <= 4;
            return titleMatches && artistMatches && durationMatches;
        }) || candidates[0];
        return resolve(match);
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        return null;
    }
}
