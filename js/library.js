//js/library.js
// Local library: folders containing playlists of track snapshots,
// persisted in localStorage. CSV import/export for portability.
//
// CSV columns: title,artist,album,isrc,tidal_id,deezer_id,duration,source

export const LIBRARY_STORAGE_KEY = 'yuke-library-v1';
export const LIBRARY_PLAYLIST_PREFIX = 'lib:';

const CSV_HEADERS = ['title', 'artist', 'album', 'isrc', 'tidal_id', 'deezer_id', 'duration', 'source'];

function uid(prefix) {
    return `${prefix}:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

let sharedInstance = null;

export class LibraryStore {
    constructor() {
        // Singleton: every caller shares one in-memory copy + persisted state
        if (sharedInstance) return sharedInstance;
        this.data = this._load();
        sharedInstance = this;
    }

    _load() {
        try {
            const raw = localStorage.getItem(LIBRARY_STORAGE_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            if (parsed && Array.isArray(parsed.folders) && Array.isArray(parsed.playlists)) return parsed;
        } catch {}
        return { folders: [], playlists: [] };
    }

    save() {
        try { localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(this.data)); } catch {}
    }

    createFolder(name) {
        const folder = { id: uid('folder'), name: String(name || '').trim() || 'Untitled Folder', playlistIds: [] };
        this.data.folders.push(folder);
        this.save();
        return folder;
    }

    deleteFolder(id) {
        const folder = this.data.folders.find(f => f.id === id);
        if (folder) {
            for (const playlistId of folder.playlistIds) {
                const playlist = this.getPlaylist(playlistId);
                if (playlist) playlist.folderId = null;
            }
        }
        this.data.folders = this.data.folders.filter(f => f.id !== id);
        this.save();
    }

    createPlaylist(name, folderId = null) {
        const playlist = {
            id: uid(LIBRARY_PLAYLIST_PREFIX.replace(':', '')),
            name: String(name || '').trim() || 'Untitled Playlist',
            folderId: folderId || null,
            tracks: [],
            createdAt: new Date().toISOString()
        };
        this.data.playlists.push(playlist);
        if (folderId) {
            const folder = this.getFolder(folderId);
            if (folder && !folder.playlistIds.includes(playlist.id)) folder.playlistIds.push(playlist.id);
        }
        this.save();
        return playlist;
    }

    deletePlaylist(id) {
        this.data.playlists = this.data.playlists.filter(p => p.id !== id);
        for (const folder of this.data.folders) {
            folder.playlistIds = folder.playlistIds.filter(pid => pid !== id);
        }
        this.save();
    }

    movePlaylistToFolder(playlistId, folderId) {
        const playlist = this.getPlaylist(playlistId);
        if (!playlist) return;
        for (const folder of this.data.folders) {
            folder.playlistIds = folder.playlistIds.filter(pid => pid !== playlistId);
        }
        playlist.folderId = folderId || null;
        if (folderId) {
            const folder = this.getFolder(folderId);
            if (folder) folder.playlistIds.push(playlistId);
        }
        this.save();
    }

    getFolder(id) {
        return this.data.folders.find(f => f.id === id) || null;
    }

    getPlaylist(id) {
        return this.data.playlists.find(p => p.id === id) || null;
    }

    addTrackToPlaylist(playlistId, track) {
        const playlist = this.getPlaylist(playlistId);
        if (!playlist || !track) return false;
        const snapshot = snapshotTrack(track);
        const exists = playlist.tracks.some(t => t.id === snapshot.id && snapshot.id);
        if (!exists) {
            playlist.tracks.push(snapshot);
            this.save();
            return true;
        }
        return false;
    }

    removeTrackFromPlaylist(playlistId, index) {
        const playlist = this.getPlaylist(playlistId);
        if (!playlist) return;
        playlist.tracks.splice(index, 1);
        this.save();
    }

    allPlaylists() {
        return this.data.playlists;
    }
}

export function snapshotTrack(track) {
    if (!track) return null;
    return {
        id: track.id ?? null,
        source: track.source || (String(track.id || '').startsWith('deezer:') ? 'deezer' : 'tidal'),
        title: track.title || 'Unknown Title',
        duration: track.duration ?? null,
        isrc: track.isrc || null,
        explicit: !!track.explicit,
        artist: track.artist ? { id: track.artist.id ?? null, name: track.artist.name || 'Unknown Artist' } : { name: 'Unknown Artist' },
        artists: Array.isArray(track.artists) ? track.artists.map(a => ({ id: a.id ?? null, name: a.name || String(a) })) : [],
        album: track.album ? {
            id: track.album.id ?? null,
            title: track.album.title || '',
            cover: track.album.cover || null,
            releaseDate: track.album.releaseDate || null,
            vibrantColor: track.album.vibrantColor || null
        } : null,
        audioQuality: track.audioQuality || null
    };
}

function csvEscape(value) {
    const str = value === null || value === undefined ? '' : String(value);
    return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

export function tracksToCsv(tracks) {
    const rows = [CSV_HEADERS.join(',')];
    for (const track of tracks || []) {
        const tidalId = track.source === 'tidal' ? String(track.id ?? '').replace(/^tidal:/, '') : '';
        const deezerId = track.source === 'deezer' ? String(track.id ?? '').replace(/^deezer:/, '') : '';
        rows.push([
            csvEscape(track.title || ''),
            csvEscape(track.artists?.[0]?.name || track.artist?.name || ''),
            csvEscape(track.album?.title || ''),
            csvEscape(track.isrc || ''),
            csvEscape(tidalId),
            csvEscape(deezerId),
            csvEscape(track.duration ?? ''),
            csvEscape(track.source || '')
        ].join(','));
    }
    return rows.join('\n');
}

export function playlistsToCsv(playlists) {
    const all = [];
    for (const playlist of playlists || []) {
        for (const track of playlist.tracks || []) all.push(track);
    }
    return tracksToCsv(all);
}

export function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    const input = String(text || '');
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (inQuotes) {
            if (ch === '"') {
                if (input[i + 1] === '"') { field += '"'; i++; }
                else inQuotes = false;
            } else field += ch;
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ',') {
            row.push(field); field = '';
        } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && input[i + 1] === '\n') i++;
            row.push(field); field = '';
            if (row.some(cell => cell.trim() !== '')) rows.push(row);
            row = [];
        } else {
            field += ch;
        }
    }
    if (field !== '' || row.length) {
        row.push(field);
        if (row.some(cell => cell.trim() !== '')) rows.push(row);
    }
    return rows;
}

export function csvToTracks(text) {
    const rows = parseCsv(text);
    if (!rows.length) return [];
    const header = rows[0].map(h => h.trim().toLowerCase().replace(/^﻿/, ''));
    const hasHeader = header.includes('title') || header.includes('artist');
    const dataRows = hasHeader ? rows.slice(1) : rows;
    const indexOf = (name, fallback) => {
        const idx = header.indexOf(name);
        return hasHeader && idx >= 0 ? idx : fallback;
    };
    const col = {
        title: indexOf('title', 0),
        artist: indexOf('artist', 1),
        album: indexOf('album', 2),
        isrc: indexOf('isrc', 3),
        tidalId: indexOf('tidal_id', 4),
        deezerId: indexOf('deezer_id', 5),
        duration: indexOf('duration', 6),
        source: indexOf('source', 7)
    };

    return dataRows.map(cells => {
        const get = (idx) => String(cells[idx] || '').trim();
        const source = get(col.source).toLowerCase() === 'deezer' ? 'deezer' : 'tidal';
        const tidalRaw = get(col.tidalId);
        const deezerRaw = get(col.deezerId);
        const id = source === 'deezer'
            ? (deezerRaw ? `deezer:${deezerRaw}` : null)
            : (tidalRaw ? (isNaN(Number(tidalRaw)) ? tidalRaw : Number(tidalRaw)) : null);
        const duration = parseFloat(get(col.duration));
        return snapshotTrack({
            id,
            source,
            title: get(col.title) || 'Unknown Title',
            duration: isNaN(duration) ? null : duration,
            isrc: get(col.isrc) || null,
            artist: { name: get(col.artist) || 'Unknown Artist' },
            artists: get(col.artist) ? [{ name: get(col.artist) }] : [],
            album: get(col.album) ? { title: get(col.album) } : null
        });
    }).filter(track => track && track.title);
}

export function downloadTextFile(text, filename, mime = 'text/csv') {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
