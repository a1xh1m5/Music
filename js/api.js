//js/api.js
import { RATE_LIMIT_ERROR_MESSAGE, deriveTrackQuality, delay, getTrackTitle, getTrackArtists } from './utils.js';
import { APICache } from './cache.js';
import { sourceSettings } from './storage.js';
import {
    isDeezerId, deezerRawId, searchDeezer, searchDeezerAll, getDeezerAlbum, getDeezerArtist,
    getDeezerPlaylist, getDeezerTrackDetail, findDeezerStreamUrl
} from './deezer.js';
import { decryptDeezerStreamUrlToBlob } from './deezer-decrypt.js';

export const DASH_MANIFEST_UNAVAILABLE_CODE = 'DASH_MANIFEST_UNAVAILABLE';

export class LosslessAPI {
    constructor(settings) {
        this.settings = settings;
        this.cache = new APICache({
            maxSize: 200,
            ttl: 1000 * 60 * 30
        });
        this.streamCache = new Map();

        setInterval(() => {
            this.cache.clearExpired();
            this.pruneStreamCache();
        }, 1000 * 60 * 5);
    }

    pruneStreamCache() {
        if (this.streamCache.size > 50) {
            const entries = Array.from(this.streamCache.entries());
            const toDelete = entries.slice(0, entries.length - 50);
            toDelete.forEach(([key]) => this.streamCache.delete(key));
        }
    }

    async fetchWithRetry(relativePath, options = {}) {
        const instances = await this.settings.getInstances();
        if (instances.length === 0) {
            throw new Error("No API instances configured.");
        }

        const maxRetries = 3;
        let lastError = null;

        for (const baseUrl of instances) {
            const url = baseUrl.endsWith('/')
                ? `${baseUrl}${relativePath.substring(1)}`
                : `${baseUrl}${relativePath}`;

            for (let attempt = 1; attempt <= maxRetries; attempt++) {
                // Per-attempt timeout so a dead instance cannot hang a
                // chained fallback to the next source forever.
                const timeoutController = new AbortController();
                const timeoutId = setTimeout(() => timeoutController.abort(), 10000);
                const signal = options.signal
                    ? (typeof AbortSignal.any === 'function'
                        ? AbortSignal.any([options.signal, timeoutController.signal])
                        : options.signal)
                    : timeoutController.signal;
                try {
                    const response = await fetch(url, { signal });
                    clearTimeout(timeoutId);

                    if (response.status === 429) {
                        throw new Error(RATE_LIMIT_ERROR_MESSAGE);
                    }

                    if (response.ok) {
                        return response;
                    }

                    if (response.status === 401) {
                        let errorData;
                        try {
                            errorData = await response.clone().json();
                        } catch {}

                        if (errorData?.subStatus === 11002) {
                            lastError = new Error(errorData?.userMessage || 'Authentication failed');
                            if (attempt < maxRetries) {
                                await delay(200 * attempt);
                                continue;
                            }
                        }
                    }

                    if (response.status >= 500 && attempt < maxRetries) {
                        await delay(200 * attempt);
                        continue;
                    }

                    lastError = new Error(`Request failed with status ${response.status}`);
                    break;

                } catch (error) {
                    clearTimeout(timeoutId);
                    // Only a caller-requested abort should stop the chain;
                    // our own per-attempt timeout just counts as a failure.
                    if (error.name === 'AbortError' && options.signal?.aborted) {
                        throw error;
                    }
                    if (error.name === 'AbortError') {
                        error = new Error('Request timed out');
                    }

                    lastError = error;

                    if (attempt < maxRetries) {
                        await delay(200 * attempt);
                    }
                }
            }
        }

        throw lastError || new Error(`All API instances failed for: ${relativePath}`);
    }

    findSearchSection(source, key, visited) {
        if (!source || typeof source !== 'object') return;

        if (Array.isArray(source)) {
            for (const e of source) {
                const f = this.findSearchSection(e, key, visited);
                if (f) return f;
            }
            return;
        }

        if (visited.has(source)) return;
        visited.add(source);

        if ('items' in source && Array.isArray(source.items)) return source;

        if (key in source) {
            const f = this.findSearchSection(source[key], key, visited);
            if (f) return f;
        }

        for (const v of Object.values(source)) {
            const f = this.findSearchSection(v, key, visited);
            if (f) return f;
        }
    }

    buildSearchResponse(section) {
        const items = section?.items ?? [];
        return {
            items,
            limit: section?.limit ?? items.length,
            offset: section?.offset ?? 0,
            totalNumberOfItems: section?.totalNumberOfItems ?? items.length
        };
    }

    normalizeSearchResponse(data, key) {
        const section = this.findSearchSection(data, key, new Set());
        return this.buildSearchResponse(section);
    }

    prepareTrack(track) {
        let normalized = track;
        if (normalized && !normalized.source) {
            normalized = { ...normalized, source: 'tidal' };
        }

        if (!track.artist && Array.isArray(track.artists) && track.artists.length > 0) {
            normalized = { ...track, artist: track.artists[0] };
        }

        const derivedQuality = deriveTrackQuality(normalized);
        if (derivedQuality && normalized.audioQuality !== derivedQuality) {
            normalized = { ...normalized, audioQuality: derivedQuality };
        }

        return normalized;
    }

    prepareAlbum(album) {
        let normalized = album && !album.source ? { ...album, source: 'tidal' } : album;
        if (!normalized.artist && Array.isArray(normalized.artists) && normalized.artists.length > 0) {
            return { ...normalized, artist: normalized.artists[0] };
        }
        return normalized;
    }

    preparePlaylist(playlist) {
        return playlist;
    }

    prepareArtist(artist) {
        let normalized = artist && !artist.source ? { ...artist, source: 'tidal' } : artist;
        if (!normalized.type && Array.isArray(normalized.artistTypes) && normalized.artistTypes.length > 0) {
            return { ...normalized, type: normalized.artistTypes[0] };
        }
        return normalized;
    }

    parseTrackLookup(data) {
        const entries = Array.isArray(data) ? data : [data];
        let track, info, originalTrackUrl;

        for (const entry of entries) {
            if (!entry || typeof entry !== 'object') continue;

            if (!track && 'duration' in entry) {
                track = entry;
                continue;
            }

            if (!info && 'manifest' in entry) {
                info = entry;
                continue;
            }

            if (!originalTrackUrl && 'OriginalTrackUrl' in entry) {
                const candidate = entry.OriginalTrackUrl;
                if (typeof candidate === 'string') {
                    originalTrackUrl = candidate;
                }
            }
        }

        if (!track || !info) {
            throw new Error('Malformed track response');
        }

        return { track, info, originalTrackUrl };
    }

    extractStreamUrlFromManifest(manifest) {
        try {
            const decoded = atob(manifest);

            try {
                const parsed = JSON.parse(decoded);
                if (parsed?.urls?.[0]) {
                    return parsed.urls[0];
                }
            } catch {
                const match = decoded.match(/https?:\/\/[\w\-.~:?#[@!$&'()*+,;=%/]+/);
                return match ? match[0] : null;
            }
        } catch (error) {
            console.error('Failed to decode manifest:', error);
            return null;
        }
    }

    _sourceCacheIdentity() {
        return `${sourceSettings.getMode()}|T:${sourceSettings.getTidalBase()}|D:${sourceSettings.getDeezerBase()}`;
    }

    _emptySearchSection() {
        return { items: [], limit: 0, offset: 0, totalNumberOfItems: 0 };
    }

    // Sources to try for the current settings, in order. Deezer is dropped
    // from the chain when no Deezer base URL is configured.
    _sourceOrder() {
        return sourceSettings.getOrder().filter(source =>
            source === 'tidal' ? !!sourceSettings.getTidalBase() : sourceSettings.isDeezerEnabled()
        );
    }

    async _searchChained(kind, query, options = {}) {
        const cacheKey = `${kind}:${this._sourceCacheIdentity()}`;
        const cached = await this.cache.get(`search_${kind}`, cacheKey + ':' + query);
        if (cached) return cached;

        const tidalFn = {
            tracks: '_searchTracksTidal',
            artists: '_searchArtistsTidal',
            albums: '_searchAlbumsTidal',
            playlists: '_searchPlaylistsTidal'
        }[kind];

        let result = this._emptySearchSection();
        let lastError = null;
        for (const source of this._sourceOrder()) {
            try {
                const res = source === 'tidal'
                    ? await this[tidalFn](query, options)
                    : await searchDeezer(sourceSettings.getDeezerBase(), kind, query, options);
                if (res?.items?.length) {
                    result = res;
                    break;
                }
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                lastError = error;
                console.debug(`Search (${kind}) failed on ${source}:`, error);
            }
        }

        // Surface rate-limit failures instead of a misleading empty result
        if (!result.items.length && lastError?.status === 429) {
            const rateError = new Error('Deezer is rate-limited right now (429). Try again in a few seconds.');
            rateError.status = 429;
            throw rateError;
        }

        if (result.items.length) {
            await this.cache.set(`search_${kind}`, cacheKey + ':' + query, result);
        }
        return result;
    }

    async searchAll(query, options = {}) {
        const cacheKey = `${this._sourceCacheIdentity()}:${query}`;
        const cached = await this.cache.get('search_all', cacheKey);
        if (cached) return cached;
        let lastError = null;
        for (const source of this._sourceOrder()) {
            try {
                let result;
                if (source === 'deezer') {
                    result = await searchDeezerAll(sourceSettings.getDeezerBase(), query, options);
                } else {
                    const [tracks, artists, albums, playlists] = await Promise.all([
                        this._searchTracksTidal(query, options),
                        this._searchArtistsTidal(query, options),
                        this._searchAlbumsTidal(query, options),
                        this._searchPlaylistsTidal(query, options)
                    ]);
                    result = { tracks, artists, albums, playlists };
                }
                const hasResults = Object.values(result).some(section => section?.items?.length);
                if (hasResults) {
                    await this.cache.set('search_all', cacheKey, result);
                    return result;
                }
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                lastError = error;
            }
        }
        if (lastError?.status === 429) throw lastError;
        return { tracks: this._emptySearchSection(), artists: this._emptySearchSection(), albums: this._emptySearchSection(), playlists: this._emptySearchSection() };
    }

    async searchTracks(query, options = {}) {
        return this._searchChained('tracks', query, options);
    }

    async searchArtists(query, options = {}) {
        return this._searchChained('artists', query, options);
    }

    async searchAlbums(query, options = {}) {
        return this._searchChained('albums', query, options);
    }

    async searchPlaylists(query, options = {}) {
        return this._searchChained('playlists', query, options);
    }

    async _searchTracksTidal(query, options = {}) {
        const cacheQuery = `${sourceSettings.getTidalBase()}|${query}`;
        const cached = await this.cache.get('search_tracks_tidal', cacheQuery);
        if (cached) return cached;

        try {
            const response = await this.fetchWithRetry(`/search/?s=${encodeURIComponent(query)}`, options);
            const data = await response.json();
            const normalized = this.normalizeSearchResponse(data, 'tracks');
            const result = {
                ...normalized,
                items: normalized.items.map(t => this.prepareTrack(t))
            };

            if (result.items.length) await this.cache.set('search_tracks_tidal', cacheQuery, result);
            return result;
        } catch (error) {
            if (error.name === 'AbortError') throw error;
            console.error('Track search failed:', error);
            return { items: [], limit: 0, offset: 0, totalNumberOfItems: 0 };
        }
    }

    async _searchArtistsTidal(query, options = {}) {
        const cacheQuery = `${sourceSettings.getTidalBase()}|${query}`;
        const cached = await this.cache.get('search_artists_tidal', cacheQuery);
        if (cached) return cached;

        try {
            const response = await this.fetchWithRetry(`/search/?a=${encodeURIComponent(query)}`, options);
            const data = await response.json();
            const normalized = this.normalizeSearchResponse(data, 'artists');
            const result = {
                ...normalized,
                items: normalized.items.map(a => this.prepareArtist(a))
            };

            if (result.items.length) await this.cache.set('search_artists_tidal', cacheQuery, result);
            return result;
        } catch (error) {
            if (error.name === 'AbortError') throw error;
            console.error('Artist search failed:', error);
            return { items: [], limit: 0, offset: 0, totalNumberOfItems: 0 };
        }
    }

    async _searchAlbumsTidal(query, options = {}) {
        const cacheQuery = `${sourceSettings.getTidalBase()}|${query}`;
        const cached = await this.cache.get('search_albums_tidal', cacheQuery);
        if (cached) return cached;

        try {
            const response = await this.fetchWithRetry(`/search/?al=${encodeURIComponent(query)}`, options);
            const data = await response.json();
            const normalized = this.normalizeSearchResponse(data, 'albums');
            const result = {
                ...normalized,
                items: normalized.items.map(a => this.prepareAlbum(a))
            };

            if (result.items.length) await this.cache.set('search_albums_tidal', cacheQuery, result);
            return result;
        } catch (error) {
            if (error.name === 'AbortError') throw error;
            console.error('Album search failed:', error);
            return { items: [], limit: 0, offset: 0, totalNumberOfItems: 0 };
        }
    }

    async _searchPlaylistsTidal(query, options = {}) {
        const cacheQuery = `${sourceSettings.getTidalBase()}|${query}`;
        const cached = await this.cache.get('search_playlists_tidal', cacheQuery);
        if (cached) return cached;

        try {
            const response = await this.fetchWithRetry(`/search/?p=${encodeURIComponent(query)}`, options);
            const data = await response.json();
            const normalized = this.normalizeSearchResponse(data, 'playlists');
            const result = {
                ...normalized,
                items: normalized.items.map(p => this.preparePlaylist(p))
            };

            if (result.items.length) await this.cache.set('search_playlists_tidal', cacheQuery, result);
            return result;
        } catch (error) {
            if (error.name === 'AbortError') throw error;
            console.error('Playlist search failed:', error);
            return { items: [], limit: 0, offset: 0, totalNumberOfItems: 0 };
        }
    }

    async getAlbum(id) {
        if (isDeezerId(id)) {
            const cacheId = `${sourceSettings.getDeezerBase()}:${id}`;
            const cached = await this.cache.get('album_deezer', cacheId);
            if (cached) return cached;
            const result = await getDeezerAlbum(sourceSettings.getDeezerBase(), deezerRawId(id));
            await this.cache.set('album_deezer', cacheId, result);
            return result;
        }
        return this._getAlbumTidal(id);
    }

    async _getAlbumTidal(id) {
        const cacheId = `${sourceSettings.getTidalBase()}:${id}`;
        const cached = await this.cache.get('album', cacheId);
        if (cached) return cached;

        const response = await this.fetchWithRetry(`/album/?id=${id}`);
        const jsonData = await response.json();
        
        // Unwrap the data property if it exists
        const data = jsonData.data || jsonData;
        
        let album, tracksSection;
        
        if (data && typeof data === 'object' && !Array.isArray(data)) {
            // Check for album metadata at root level
            if ('numberOfTracks' in data || 'title' in data) {
                album = this.prepareAlbum(data);
            }
            
            // Set tracksSection if items exist
            if ('items' in data) {
                tracksSection = data;
                
                // If we still don't have album but have items with tracks, try to extract album from first track
                if (!album && data.items && data.items.length > 0) {
                    const firstItem = data.items[0];
                    const track = firstItem.item || firstItem;
                    
                    // Check if track has album property
                    if (track && track.album) {
                        album = this.prepareAlbum(track.album);
                    }
                }
            }
        }
        
        if (!album) throw new Error('Album not found');

        // If album exists but has no artist, try to extract from tracks
        if (album && !album.artist && tracksSection?.items && tracksSection.items.length > 0) {
            const firstTrack = tracksSection.items[0];
            const track = firstTrack.item || firstTrack;
            if (track && track.artist) {
                album = { ...album, artist: track.artist };
            }
        }

        // If album exists but has no releaseDate, try to extract from tracks
        if (album && !album.releaseDate && tracksSection?.items && tracksSection.items.length > 0) {
            const firstTrack = tracksSection.items[0];
            const track = firstTrack.item || firstTrack;

            if (track) {
                if (track.album && track.album.releaseDate) {
                    album = { ...album, releaseDate: track.album.releaseDate };
                } else if (track.streamStartDate) {
                    album = { ...album, releaseDate: track.streamStartDate.split('T')[0] };
                }
            }
        }

        const tracks = (tracksSection?.items || []).map(i => this.prepareTrack(i.item || i));
        const result = { album, tracks };

        await this.cache.set('album', cacheId, result);
        return result;
    }

    async getPlaylist(id) {
        if (isDeezerId(id)) {
            const cacheId = `${sourceSettings.getDeezerBase()}:${id}`;
            const cached = await this.cache.get('playlist_deezer', cacheId);
            if (cached) return cached;
            const result = await getDeezerPlaylist(sourceSettings.getDeezerBase(), deezerRawId(id));
            await this.cache.set('playlist_deezer', cacheId, result);
            return result;
        }
        return this._getPlaylistTidal(id);
    }

    async _getPlaylistTidal(id) {
        const cacheId = `${sourceSettings.getTidalBase()}:${id}`;
        const cached = await this.cache.get('playlist', cacheId);
        if (cached) return cached;

        const response = await this.fetchWithRetry(`/playlist/?id=${id}`);
        const jsonData = await response.json();
        
        // Unwrap the data property if it exists
        const data = jsonData.data || jsonData;
        
        let playlist = null;
        let tracksSection = null;

        // Check for direct playlist property (common in v2 responses)
        if (data.playlist) {
            playlist = data.playlist;
        }

        // Check for direct items property
        if (data.items) {
            tracksSection = { items: data.items };
        }

        // Fallback: iterate if we still missed something or if structure is flat array
        if (!playlist || !tracksSection) {
            const entries = Array.isArray(data) ? data : [data];
            for (const entry of entries) {
                if (!entry || typeof entry !== 'object') continue;

                if (!playlist && ('uuid' in entry || 'numberOfTracks' in entry || ('title' in entry && 'id' in entry))) {
                    playlist = entry;
                }

                if (!tracksSection && 'items' in entry) {
                    tracksSection = entry;
                }
            }
        }
        
        // Fallback 2: If we have a list of entries but no explicit playlist object, try to find one that looks like a playlist
        if (!playlist && Array.isArray(data)) {
             for (const entry of data) {
                if (entry && typeof entry === 'object' && ('uuid' in entry || 'numberOfTracks' in entry)) {
                    playlist = entry;
                    break;
                }
            }
        }

        if (!playlist) throw new Error('Playlist not found');

        const tracks = (tracksSection?.items || []).map(i => this.prepareTrack(i.item || i));
        const result = { playlist, tracks };

        await this.cache.set('playlist', cacheId, result);
        return result;
    }

    async getArtist(artistId) {
        if (isDeezerId(artistId)) {
            const cacheId = `${sourceSettings.getDeezerBase()}:${artistId}`;
            const cached = await this.cache.get('artist_deezer', cacheId);
            if (cached) return cached;
            const result = await getDeezerArtist(sourceSettings.getDeezerBase(), deezerRawId(artistId));
            await this.cache.set('artist_deezer', cacheId, result);
            return result;
        }
        return this._getArtistTidal(artistId);
    }

    async _getArtistTidal(artistId) {
        const cacheId = `${sourceSettings.getTidalBase()}:${artistId}`;
        const cached = await this.cache.get('artist', cacheId);
        if (cached) return cached;

        const [primaryResponse, contentResponse] = await Promise.all([
            this.fetchWithRetry(`/artist/?id=${artistId}`),
            this.fetchWithRetry(`/artist/?f=${artistId}`)
        ]);

        const primaryJsonData = await primaryResponse.json();
        
        // Unwrap data property if it exists, then unwrap artist property if it exists
        let primaryData = primaryJsonData.data || primaryJsonData;
        const rawArtist = primaryData.artist || (Array.isArray(primaryData) ? primaryData[0] : primaryData);

        if (!rawArtist) throw new Error('Primary artist details not found.');

        const artist = {
            ...this.prepareArtist(rawArtist),
            picture: rawArtist.picture || primaryData.cover || null,
            name: rawArtist.name || 'Unknown Artist'
        };

        const contentJsonData = await contentResponse.json();
        // Unwrap data property if it exists
        const contentData = contentJsonData.data || contentJsonData;
        const entries = Array.isArray(contentData) ? contentData : [contentData];

        const albumMap = new Map();
        const trackMap = new Map();

        const isTrack = v => v?.id && v.duration && v.album;
        const isAlbum = v => v?.id && 'numberOfTracks' in v;

        const scan = (value, visited = new Set()) => {
            if (!value || typeof value !== 'object' || visited.has(value)) return;
            visited.add(value);

            if (Array.isArray(value)) {
                value.forEach(item => scan(item, visited));
                return;
            }

            const item = value.item || value;
            if (isAlbum(item)) albumMap.set(item.id, this.prepareAlbum(item));
            if (isTrack(item)) trackMap.set(item.id, this.prepareTrack(item));

            Object.values(value).forEach(nested => scan(nested, visited));
        };

        entries.forEach(entry => scan(entry));

        // Attempt to find more albums/EPs via search since the direct feed might be limited
        try {
            const searchResults = await this._searchAlbumsTidal(artist.name);
            if (searchResults && searchResults.items) {
                const numericArtistId = Number(artistId);
                
                for (const item of searchResults.items) {
                    const itemArtistId = item.artist?.id;
                    const matchesArtist = itemArtistId === numericArtistId || 
                                        (Array.isArray(item.artists) && item.artists.some(a => a.id === numericArtistId));

                    if (matchesArtist && !albumMap.has(item.id)) {
                        albumMap.set(item.id, item);
                    }
                }
            }
        } catch (e) {
            console.warn('Failed to fetch additional albums via search:', e);
        }

        const allReleases = Array.from(albumMap.values()).sort((a, b) =>
            new Date(b.releaseDate || 0) - new Date(a.releaseDate || 0)
        );

        const eps = allReleases.filter(a => 
            a.type === 'EP' || 
            a.type === 'SINGLE' || 
            (a.numberOfTracks < 7 && !a.type)
        );
        const albums = allReleases.filter(a => !eps.includes(a));

        const tracks = Array.from(trackMap.values())
            .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
            .slice(0, 15);

        const result = { ...artist, albums, eps, tracks };

        await this.cache.set('artist', cacheId, result);
        return result;
    }



    normalizeTrackResponse(apiResponse) {
    if (!apiResponse || typeof apiResponse !== 'object') {
        return apiResponse;
    }

    // unwrap { version, data } if present
    const raw = apiResponse.data ?? apiResponse;

    // fabricate the track object expected by parseTrackLookup
    const trackStub = {
        duration: raw.duration ?? 0,
        id: raw.trackId ?? null
    };

    // return exactly what parseTrackLookup expects
    return [trackStub, raw];
}



    
    _parseTrackArg(idOrTrack) {
        const trackObj = (idOrTrack && typeof idOrTrack === 'object') ? idOrTrack : null;
        const id = trackObj ? trackObj.id : idOrTrack;
        const source = trackObj?.source || (isDeezerId(id) ? 'deezer' : 'tidal');
        return { trackObj, id, source };
    }

    _metaFromTrack(track = {}) {
        return {
            title: getTrackTitle(track, { fallback: '' }),
            artistName: getTrackArtists(track, { fallback: '' }),
            isrc: track.isrc || null
        };
    }

    _isPlayableTidalLookup(lookup) {
        if (!lookup) return false;
        if (lookup.originalTrackUrl) return true;
        if (!lookup.info?.manifest) return false;
        const mime = lookup.info?.manifestMimeType || '';
        // DASH manifests are resolved by concatenating their segments
        // (see _dashManifestToBlobUrl), so they count as playable.
        if (mime.includes('dash')) return true;
        return !!this.extractStreamUrlFromManifest(lookup.info.manifest);
    }

    // Some Hi-Fi instances return a DASH manifest for every quality.
    // A plain <audio> element cannot play DASH, so fetch the init +
    // media segments and concatenate them into a single progressive
    // file (fMP4 containers play fine that way) served from a blob URL.
    async _dashManifestToBlobUrl(manifestB64) {
        let xml;
        try {
            xml = atob(manifestB64);
        } catch {
            return null;
        }
        const doc = new DOMParser().parseFromString(xml, 'text/xml');
        const template = doc.querySelector('SegmentTemplate');
        if (!template) return null;
        const initialization = template.getAttribute('initialization');
        const media = template.getAttribute('media');
        if (!initialization || !media) return null;

        const startNumber = parseInt(template.getAttribute('startNumber') || '1', 10);
        const bandwidth = doc.querySelector('Representation')?.getAttribute('bandwidth') || '';
        const mimeType = doc.querySelector('AdaptationSet')?.getAttribute('mimeType') || 'audio/mp4';

        const fillTemplate = (number, time) => media
            .replaceAll('$Number$', String(number))
            .replaceAll('$Bandwidth$', String(bandwidth))
            .replaceAll('$Time$', String(time ?? 0))
            .replaceAll('$Number%04d$', String(number).padStart(4, '0'));

        const segmentUrls = [];
        const timeline = doc.querySelectorAll('SegmentTimeline S');
        if (timeline.length) {
            let number = startNumber;
            let time = 0;
            timeline.forEach(s => {
                const d = parseInt(s.getAttribute('d') || '0', 10);
                if (s.getAttribute('t') !== null) time = parseInt(s.getAttribute('t'), 10);
                const repeat = parseInt(s.getAttribute('r') || '0', 10);
                for (let i = 0; i <= repeat; i++) {
                    segmentUrls.push(fillTemplate(number++, time));
                    time += d;
                }
            });
        } else {
            // No timeline: derive the count from duration / segment duration
            const timescale = parseFloat(template.getAttribute('timescale') || '1');
            const segDuration = parseFloat(template.getAttribute('duration') || '0');
            const pres = doc.querySelector('Period')?.getAttribute('mediaPresentationDuration') || '';
            const match = pres.match(/PT(?:(\d+)H)?(?:(\d+)M)?([\d.]+)S/);
            const totalSeconds = match
                ? (parseInt(match[1] || '0', 10) * 3600) + (parseInt(match[2] || '0', 10) * 60) + parseFloat(match[3] || '0')
                : 0;
            if (!segDuration || !totalSeconds) return null;
            const count = Math.ceil(totalSeconds / (segDuration / timescale));
            for (let i = 0; i < count; i++) {
                segmentUrls.push(fillTemplate(startNumber + i, Math.round(i * segDuration)));
            }
        }
        if (!segmentUrls.length) return null;

        const chunks = [];
        for (const url of [initialization, ...segmentUrls]) {
            const resp = await fetch(url);
            if (!resp.ok) throw new Error(`DASH segment fetch failed: ${resp.status}`);
            chunks.push(await resp.arrayBuffer());
        }
        const blob = new Blob(chunks, { type: mimeType });
        return URL.createObjectURL(blob);
    }

    async _lookupToStreamUrl(lookup) {
        if (!lookup) return null;
        if (lookup.originalTrackUrl) return lookup.originalTrackUrl;
        if (lookup.info?.streamUrl) return lookup.info.streamUrl;
        const mime = lookup.info?.manifestMimeType || '';
        if (mime.includes('dash') && lookup.info?.manifest) {
            return this._dashManifestToBlobUrl(lookup.info.manifest);
        }
        if (lookup.info?.manifest) {
            return this.extractStreamUrlFromManifest(lookup.info.manifest);
        }
        return null;
    }

    async _getTrackTidal(id, quality = 'LOSSLESS') {
        // /track/ has no Atmos quality; Atmos is served via /trackManifests/
        const apiQuality = quality === 'DOLBY_ATMOS' ? 'LOSSLESS' : quality;
        const cacheKey = `tidal:${sourceSettings.getTidalBase()}:${id}_${quality}`;
        const cached = await this.cache.get('track', cacheKey);
        if (cached) return cached;

        const response = await this.fetchWithRetry(`/track/?id=${id}&quality=${apiQuality}`);
        const jsonResponse = await response.json();
        const result = this.parseTrackLookup(this.normalizeTrackResponse(jsonResponse));
        result.source = 'tidal';

        await this.cache.set('track', cacheKey, result);
        return result;
    }

    async _getTrackDeezer(rawId) {
        const cacheKey = `deezer:${sourceSettings.getDeezerBase()}:${rawId}`;
        const cached = await this.cache.get('track', cacheKey);
        if (cached?.originalTrackUrl) return cached;

        const detail = await getDeezerTrackDetail(sourceSettings.getDeezerBase(), rawId);
        const result = {
            track: detail.track,
            info: { manifest: null, streamUrl: detail.streamUrl, manifestMimeType: null },
            originalTrackUrl: detail.streamUrl || null,
            source: 'deezer'
        };
        if (result.originalTrackUrl) {
            await this.cache.set('track', cacheKey, result);
        }
        return result;
    }

    async _fetchTidalMeta(id) {
        try {
            const response = await this.fetchWithRetry(`/info/?id=${id}`);
            const json = await response.json();
            const data = json?.data || json;
            return {
                title: data?.title || '',
                artistName: data?.artist?.name || data?.artists?.[0]?.name || '',
                isrc: data?.isrc || null
            };
        } catch {
            return {};
        }
    }

    async _resolveDeezerFromMeta(meta) {
        if (!sourceSettings.isDeezerEnabled()) return null;
        const found = await findDeezerStreamUrl(sourceSettings.getDeezerBase(), meta).catch(() => null);
        if (!found?.streamUrl) return null;
        return {
            track: found.track,
            info: { manifest: null, streamUrl: found.streamUrl, manifestMimeType: null },
            originalTrackUrl: found.streamUrl,
            source: 'deezer'
        };
    }

    async _findTidalCandidate(meta) {
        let candidate = null;
        if (meta.isrc) {
            try {
                const response = await this.fetchWithRetry(`/search/?i=${encodeURIComponent(meta.isrc)}`);
                const section = this.normalizeSearchResponse(await response.json(), 'tracks');
                // Some instances ignore the ISRC parameter and return a
                // generic track list - only accept an exact ISRC match.
                candidate = section.items.find(item => item.isrc === meta.isrc) || null;
            } catch {}
        }
        if (!candidate && (meta.title || meta.artistName)) {
            const results = await this._searchTracksTidal(`${meta.title} ${meta.artistName}`.trim());
            candidate = (meta.isrc && results.items.find(item => item.isrc === meta.isrc))
                || results.items[0]
                || null;
        }
        return candidate;
    }

    async _resolveTidalFromMeta(meta, quality) {
        const candidate = await this._findTidalCandidate(meta);
        if (!candidate) return null;
        const lookup = await this._getTrackTidal(candidate.id, quality);
        return this._isPlayableTidalLookup(lookup) ? lookup : null;
    }

    // TIDAL adaptive manifests via /trackManifests/ (binimum/hifi-api):
    // returns a DASH (.mpd) URI to be played with Shaka Player. Handles
    // the 202 playback-queue response by polling statusUrl.
    async _getTrackManifestsUri(tidalId, quality = 'LOSSLESS', manifestType = sourceSettings.getTidalManifestType()) {
        const formatsByQuality = {
            DOLBY_ATMOS: ['EAC3_JOC'],
            HI_RES_LOSSLESS: ['FLAC_HIRES', 'FLAC'],
            LOSSLESS: ['FLAC'],
            HIGH: ['AACLC', 'HEAACV1'],
            LOW: ['HEAACV1']
        };
        const formats = formatsByQuality[quality] || formatsByQuality.LOSSLESS;
        const params = formats.map(f => `formats=${encodeURIComponent(f)}`).join('&');
        const path = `/trackManifests/?id=${tidalId}&${params}&adaptive=false&manifestType=${encodeURIComponent(manifestType)}&uriScheme=HTTPS&usage=PLAYBACK`;

        const response = await this.fetchWithRetry(path);
        let json = await response.json();

        if (json?.status === 'pending' && json?.statusUrl) {
            const bases = await this.settings.getInstances();
            const base = (bases[0] || '').replace(/\/+$/, '');
            if (!base) throw new Error('No TIDAL instance configured');
            for (let attempt = 0; attempt < 30; attempt++) {
                await delay(1000);
                const pollResponse = await fetch(`${base}${json.statusUrl}`);
                if (!pollResponse.ok) continue;
                const pollJson = await pollResponse.json();
                if (pollJson?.status === 'pending') continue;
                if (pollJson?.status === 'failed' || pollJson?.status === 'cancelled') {
                    throw new Error(`Playback request ${pollJson.status}`);
                }
                json = pollJson;
                break;
            }
        }

        const uri = json?.data?.data?.attributes?.uri || json?.data?.attributes?.uri;
        if (!uri) throw new Error('Track manifest URI not returned by instance');
        return uri;
    }

    async _descriptorTidal(trackObj, id, quality) {
        let tidalId = null;
        if (trackObj?.source !== 'deezer' && id && !isDeezerId(id)) {
            tidalId = id;
        } else if (trackObj) {
            const candidate = await this._findTidalCandidate(this._metaFromTrack(trackObj));
            tidalId = candidate?.id || null;
        }
        if (!tidalId) throw new Error('Could not resolve TIDAL track');

        try {
            const manifestType = sourceSettings.getTidalManifestType();
            const uri = await this._getTrackManifestsUri(tidalId, quality, manifestType);
            return {
                kind: manifestType === 'HLS' ? 'hls' : 'dash',
                url: uri,
                mimeType: manifestType === 'HLS' ? 'application/x-mpegURL' : 'application/dash+xml',
                source: 'tidal'
            };
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            // Legacy fallback: /track/ lookup (BTS direct URL or DASH
            // segments concatenated to a blob by _lookupToStreamUrl).
            let lookup = await this._getTrackTidal(tidalId, quality);
            if (!this._isPlayableTidalLookup(lookup)) {
                for (const fallbackQuality of ['HIGH', 'LOW']) {
                    try {
                        const downgraded = await this._getTrackTidal(tidalId, fallbackQuality);
                        if (this._isPlayableTidalLookup(downgraded)) { lookup = downgraded; break; }
                    } catch {}
                }
            }
            const url = await this._lookupToStreamUrl(lookup);
            if (!url) throw error;
            return { kind: 'direct', url, source: 'tidal' };
        }
    }

    async _descriptorDeezer(trackObj, id) {
        const base = sourceSettings.getDeezerBase();
        if (!base) throw new Error('Deezer is not configured');

        let streamUrl = null;
        let rawId = null;
        if (trackObj?.source === 'deezer' || isDeezerId(id)) {
            rawId = deezerRawId(id);
            const detail = await getDeezerTrackDetail(base, rawId);
            streamUrl = detail.streamUrl;
        } else if (trackObj) {
            const found = await findDeezerStreamUrl(base, this._metaFromTrack(trackObj));
            streamUrl = found?.streamUrl || null;
            rawId = found?.track ? deezerRawId(found.track.id) : null;
        }
        if (!streamUrl || !rawId) throw new Error('Deezer streamUrl unavailable');

        // The returned streamUrl points at Blowfish-encrypted CDN bytes;
        // fetch and decrypt them in the browser (never via /streamz/).
        const blobUrl = await decryptDeezerStreamUrlToBlob(streamUrl, rawId);
        return { kind: 'direct', url: blobUrl, source: 'deezer' };
    }

    // Resolve a playable descriptor for a track:
    // { kind: 'dash'|'hls'|'direct', url, mimeType?, source }
    // Sources are tried in the configured order (options.onlySource to
    // force one); the first that resolves wins.
    // Find the Deezer version of a (usually TIDAL) track: exact ISRC
    // match first, then title+artist. Returns a normalized Deezer track.
    async resolveDeezerVersion(track) {
        const base = sourceSettings.getDeezerBase();
        if (!base) throw new Error('Deezer is not configured in Settings');
        if (!track) throw new Error('No track selected');
        const meta = this._metaFromTrack(track);
        const found = await findDeezerStreamUrl(base, meta).catch(() => null);
        if (found?.track) return found.track;
        // findDeezerStreamUrl only returns when a streamUrl resolved;
        // fall back to a plain search hit (playback will resolve again).
        const byText = await searchDeezer(base, 'tracks', `${meta.title} ${meta.artistName}`.trim()).catch(() => null);
        const first = byText?.items?.[0];
        if (!first) throw new Error('No Deezer match found for this track');
        return first;
    }

    async resolvePlayback(trackOrId, quality = 'LOSSLESS', options = {}) {
        const { trackObj, id } = this._parseTrackArg(trackOrId);
        const effectiveTrack = trackObj || { id, source: isDeezerId(id) ? 'deezer' : 'tidal' };
        const order = options.onlySource
            ? [options.onlySource]
            : this._sourceOrder();

        let lastError = null;
        for (const source of order) {
            try {
                const descriptor = source === 'tidal'
                    ? await this._descriptorTidal(effectiveTrack, id, quality)
                    : await this._descriptorDeezer(effectiveTrack, id);
                if (descriptor?.url) return descriptor;
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                lastError = error;
            }
        }
        throw lastError || new Error('Could not resolve playback');
    }

    // Unified lookup used by player + downloads. Accepts a track id or a
    // full track object (metadata enables cross-source fallback).
    // Returns { track, info, originalTrackUrl, source } where a non-null
    // originalTrackUrl is always directly playable.
    async getTrack(idOrTrack, quality = 'LOSSLESS') {
        const { trackObj, id, source } = this._parseTrackArg(idOrTrack);
        const order = this._sourceOrder();

        if (source === 'deezer') {
            let lookup = null;
            let lastError = null;
            let meta = this._metaFromTrack(trackObj || {});
            try {
                lookup = await this._getTrackDeezer(deezerRawId(id));
                if (lookup.originalTrackUrl) return lookup;
                meta = { ...this._metaFromTrack(lookup.track || {}), ...meta };
                if (!meta.isrc) meta.isrc = lookup.track?.isrc || null;
                lastError = new Error('Deezer track has no playable streamUrl');
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                lastError = error;
            }
            if (order.includes('tidal')) {
                const resolved = await this._resolveTidalFromMeta(meta, quality).catch(() => null);
                if (resolved) return resolved;
            }
            throw lastError || new Error('Could not resolve stream URL');
        }

        let lookup = null;
        let lastError = null;
        try {
            lookup = await this._getTrackTidal(id, quality);
            if (this._isPlayableTidalLookup(lookup)) return lookup;
            lastError = new Error('TIDAL manifest is not directly playable');
            // Hi-res/DASH manifests cannot be played by <audio>; a lower
            // quality is served as a plain (BTS) manifest - downgrade.
            for (const fallbackQuality of ['HIGH', 'LOW']) {
                try {
                    const downgraded = await this._getTrackTidal(id, fallbackQuality);
                    if (this._isPlayableTidalLookup(downgraded)) return downgraded;
                } catch {}
            }
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            lastError = error;
        }

        if (order.includes('deezer')) {
            let meta = this._metaFromTrack(trackObj || {});
            if (!meta.title && !meta.isrc) {
                meta = await this._fetchTidalMeta(id);
            }
            const resolved = await this._resolveDeezerFromMeta(meta).catch(() => null);
            if (resolved) return resolved;
        }

        throw lastError || new Error('Could not resolve stream URL');
    }

    // Last-resort cross-source resolution used when a stream URL is
    // returned but cannot actually be fetched/played (e.g. an encrypted
    // Deezer CDN file in a browser <audio> element). Finds the same song
    // on the other source by ISRC / title+artist and returns its URL,
    // or null when no chain fallback is available.
    async resolveFallbackUrl(track, fromSource, quality = 'LOSSLESS') {
        if (!track) return null;
        const order = this._sourceOrder();
        const meta = this._metaFromTrack(track);
        try {
            if (fromSource !== 'tidal' && order.includes('tidal')) {
                const resolved = await this._resolveTidalFromMeta(meta, quality);
                if (resolved) {
                    return this._lookupToStreamUrl(resolved);
                }
            }
            if (fromSource !== 'deezer' && order.includes('deezer')) {
                const resolved = await this._resolveDeezerFromMeta(meta);
                if (resolved?.originalTrackUrl && resolved.track) {
                    return decryptDeezerStreamUrlToBlob(
                        resolved.originalTrackUrl,
                        deezerRawId(resolved.track.id)
                    );
                }
            }
        } catch {}
        return null;
    }

    async getStreamUrl(idOrTrack, quality = 'LOSSLESS') {
        const { id, source } = this._parseTrackArg(idOrTrack);
        const cacheKey = `stream_${source}:${id}_${quality}`;

        const cached = this.streamCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
            return cached.url;
        }
        if (cached) this.streamCache.delete(cacheKey);

        const lookup = await this.getTrack(idOrTrack, quality);

        let streamUrl = await this._lookupToStreamUrl(lookup);
        if (!streamUrl) {
            throw new Error('Could not resolve stream URL');
        }

        // Deezer streamUrls are Blowfish-encrypted CDN files: decrypt
        // them in-browser and hand back a playable blob URL instead.
        if (lookup.source === 'deezer' && !streamUrl.startsWith('blob:')) {
            const rawId = deezerRawId(lookup.track?.id || id);
            streamUrl = await decryptDeezerStreamUrlToBlob(streamUrl, rawId);
        }

        const ttl = lookup.source === 'deezer' ? 10 * 60 * 1000 : 30 * 60 * 1000;
        this.streamCache.set(cacheKey, { url: streamUrl, expiresAt: Date.now() + ttl });
        return streamUrl;
    }

    async downloadTrack(idOrTrack, quality = 'LOSSLESS', filename, options = {}) {
        const { onProgress } = options;

        try {
            const streamUrl = await this.getStreamUrl(idOrTrack, quality);

            let response;
            try {
                response = await fetch(streamUrl, {
                    cache: 'no-store',
                    signal: options.signal
                });
                if (!response.ok) throw new Error(`Fetch failed: ${response.status}`);
            } catch (fetchError) {
                if (fetchError.name === 'AbortError') throw fetchError;
                const trackObj = (idOrTrack && typeof idOrTrack === 'object') ? idOrTrack : null;
                const fallbackUrl = trackObj
                    ? await this.resolveFallbackUrl(trackObj, trackObj.source, quality).catch(() => null)
                    : null;
                if (!fallbackUrl || fallbackUrl === streamUrl) throw fetchError;
                response = await fetch(fallbackUrl, {
                    cache: 'no-store',
                    signal: options.signal
                });
                if (!response.ok) throw new Error(`Fetch failed: ${response.status}`);
            }

            const contentLength = response.headers.get('Content-Length');
            const totalBytes = contentLength ? parseInt(contentLength, 10) : 0;

            let receivedBytes = 0;

            if (response.body && onProgress) {
                const reader = response.body.getReader();
                const chunks = [];

                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;

                    if (value) {
                        chunks.push(value);
                        receivedBytes += value.byteLength;

                        onProgress({
                            stage: 'downloading',
                            receivedBytes,
                            totalBytes: totalBytes || undefined
                        });
                    }
                }

                const blob = new Blob(chunks, { type: response.headers.get('Content-Type') || 'audio/flac' });
                this.triggerDownload(blob, filename);
            } else {
                const blob = await response.blob();
                if (onProgress) {
                    onProgress({
                        stage: 'downloading',
                        receivedBytes: blob.size,
                        totalBytes: blob.size
                    });
                }
                this.triggerDownload(blob, filename);
            }
        } catch (error) {
            if (error.name === 'AbortError') {
                throw error;
            }
            console.error("Download failed:", error);
            if (error.message === RATE_LIMIT_ERROR_MESSAGE) {
                throw error;
            }
            throw new Error('Download failed. The stream may require a proxy.');
        }
    }

    triggerDownload(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    getCoverUrl(id, size = '1280') {
        if (!id) {
            return `https://picsum.photos/seed/${Math.random()}/${size}`;
        }
        if (typeof id === 'string' && /^https?:\/\//.test(id)) {
            return id;
        }

        const formattedId = id.replace(/-/g, '/');
        return `https://resources.tidal.com/images/${formattedId}/${size}x${size}.jpg`;
    }

    getArtistPictureUrl(id, size = '750') {
        if (!id) {
            return `https://picsum.photos/seed/${Math.random()}/${size}`;
        }
        if (typeof id === 'string' && /^https?:\/\//.test(id)) {
            return id;
        }

        const formattedId = id.replace(/-/g, '/');
        return `https://resources.tidal.com/images/${formattedId}/${size}x${size}.jpg`;
    }

    async clearCache() {
        await this.cache.clear();
        this.streamCache.clear();
    }

    getCacheStats() {
        return {
            ...this.cache.getCacheStats(),
            streamUrls: this.streamCache.size
        };
    }
}
