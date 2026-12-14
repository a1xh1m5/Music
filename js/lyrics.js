//js/lyrics.js
import { getTrackTitle, getTrackArtists, SVG_DOWNLOAD, SVG_CLOSE } from './utils.js';
import { parseTtmlToLyricLines, lrcToLyricLines, lyricLinesToLrc, lyricLinesToPlainText } from './amll-lyrics.js';

// lrc.red identifies songs by ISRC. Search by title+artist when the
// track has no ISRC, then fetch its TTML (word-timed where available).
async function fetchLrcRedLyrics(track) {
    const normalize = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const title = getTrackTitle(track, { fallback: '' });
    const artist = getTrackArtists(track, { fallback: '' });
    let isrc = track.isrc || null;

    if (!isrc && (title || artist)) {
        try {
            const query = encodeURIComponent(`${title} ${artist}`.trim());
            const response = await fetch(`https://lrc.red/search.json?q=${query}`);
            if (response.ok) {
                const data = await response.json();
                const hits = data?.hits || [];
                const wantedTitle = normalize(title);
                const best = hits.find(hit =>
                    normalize(hit.title) === wantedTitle &&
                    (!track.duration || Math.abs((hit.duration || 0) - track.duration) <= 3.5)
                ) || hits.find(hit =>
                    (!track.duration || Math.abs((hit.duration || 0) - track.duration) <= 3.5)
                ) || hits[0];
                if (best?.isrc) isrc = best.isrc;
            }
        } catch {}
    }

    if (!isrc) return null;

    try {
        const ttmlResponse = await fetch(`https://lrc.red/s/${encodeURIComponent(isrc)}.ttml`);
        if (ttmlResponse.ok) {
            const ttmlText = await ttmlResponse.text();
            const lines = await parseTtmlToLyricLines(ttmlText);
            if (lines.length) {
                return {
                    lines,
                    lyrics: lyricLinesToPlainText(lines),
                    subtitles: lyricLinesToLrc(lines),
                    lrcText: lyricLinesToLrc(lines),
                    lyricsProvider: 'lrc.red',
                    source: 'lrc.red',
                    isrc
                };
            }
        }
    } catch {}

    try {
        const lrcResponse = await fetch(`https://lrc.red/s/${encodeURIComponent(isrc)}.lrc`);
        if (lrcResponse.ok) {
            const lrcText = await lrcResponse.text();
            const lines = lrcToLyricLines(lrcText);
            if (lines.length || lrcText.trim()) {
                return {
                    lines,
                    lyrics: lyricLinesToPlainText(lines) || lrcText,
                    subtitles: lrcText,
                    lrcText,
                    lyricsProvider: 'lrc.red',
                    source: 'lrc.red',
                    isrc
                };
            }
        }
    } catch {}

    return null;
}

export class LyricsManager {
    constructor(api) {
        this.api = api;
        this.currentLyrics = null;
        this.syncedLyrics = [];
        this.lyricsCache = new Map();
        this.lyricsRequests = new Map();
    }

    async fetchLyrics(trackOrId, options = {}) {
        const track = (trackOrId && typeof trackOrId === 'object') ? trackOrId : null;
        const trackId = track ? track.id : trackOrId;
        const isrc = String(track?.isrc || '').replace(/[\s-]/g, '').toUpperCase();
        const cacheKey = isrc || String(trackId);

        if (options.force) this.lyricsCache.delete(cacheKey);
        if (this.lyricsCache.has(cacheKey)) return this.lyricsCache.get(cacheKey);
        if (this.lyricsRequests.has(cacheKey)) return this.lyricsRequests.get(cacheKey);

        const request = this._fetchLyricsUncached(track, trackId, cacheKey)
            .finally(() => this.lyricsRequests.delete(cacheKey));
        this.lyricsRequests.set(cacheKey, request);
        return request;
    }

    async _fetchLyricsUncached(track, trackId, cacheKey) {
        const isDeezer = track?.source === 'deezer' || String(trackId).startsWith('deezer:');
        const finish = (lyricsData) => {
            if (lyricsData) {
                if (!lyricsData.lines && lyricsData.subtitles) {
                    lyricsData.lines = lrcToLyricLines(lyricsData.subtitles);
                }
                if (!lyricsData.lrcText) {
                    lyricsData.lrcText = lyricsData.subtitles || (lyricsData.lines ? lyricLinesToLrc(lyricsData.lines) : null);
                }
                // Cache successes only; a transient network miss must never
                // pin the UI in "no lyrics" until a hard refresh.
                this.lyricsCache.set(cacheKey, lyricsData);
            }
            return lyricsData;
        };

        if (track) {
            const fromLrcRed = await fetchLrcRedLyrics(track).catch(() => null);
            if (fromLrcRed) return finish(fromLrcRed);
        }

        if (!isDeezer && trackId !== null && trackId !== undefined && !String(trackId).includes(':')) {
            try {
                const response = await this.api.fetchWithRetry(`/lyrics/?id=${trackId}`);
                const data = await response.json();
                const raw = Array.isArray(data) ? data[0] : (data?.data?.lyrics || data?.lyrics || data?.data || data);
                if (raw && (raw.lyrics || raw.subtitles)) {
                    return finish({
                        lyrics: raw.lyrics || null,
                        subtitles: raw.subtitles || null,
                        lyricsProvider: raw.lyricsProvider || 'TIDAL',
                        source: 'tidal'
                    });
                }
            } catch (error) {
                console.debug('TIDAL lyrics unavailable, falling back:', error);
            }
        }

        if (track) {
            try {
                const params = new URLSearchParams({
                    track_name: getTrackTitle(track, { fallback: '' }),
                    artist_name: getTrackArtists(track, { fallback: '' })
                });
                if (track.album?.title) params.set('album_name', track.album.title);
                if (track.duration) params.set('duration', String(Math.round(track.duration)));
                const response = await fetch(`https://lrclib.net/api/get?${params}`);
                if (response.ok) {
                    const data = await response.json();
                    if (data.syncedLyrics || data.plainLyrics) {
                        return finish({
                            lyrics: data.plainLyrics || null,
                            subtitles: data.syncedLyrics || null,
                            lyricsProvider: 'LRCLIB',
                            source: 'lrclib'
                        });
                    }
                }
            } catch (error) {
                console.debug('LRCLIB lyrics unavailable:', error);
            }
        }
        return null;
    }

    parseSyncedLyrics(subtitles) {
        if (!subtitles) return [];

        const lines = subtitles.split('\n').filter(line => line.trim());
        return lines.map(line => {
            const match = line.match(/\[(\d+):(\d+)\.(\d+)\]\s*(.+)/);
            if (match) {
                const [, minutes, seconds, centiseconds, text] = match;
                const timeInSeconds = parseInt(minutes) * 60 + parseInt(seconds) + parseInt(centiseconds) / 100;
                return { time: timeInSeconds, text: text.trim() };
            }
            return null;
        }).filter(Boolean);
    }

    generateLRCContent(lyricsData, track) {
        if (!lyricsData) return null;
        const body = lyricsData.lrcText
            || lyricsData.subtitles
            || (lyricsData.lines ? lyricLinesToLrc(lyricsData.lines) : null);
        if (!body) return null;

        const trackTitle = getTrackTitle(track);
        const trackArtist = getTrackArtists(track);

        let lrc = `[ti:${trackTitle}]\n`;
        lrc += `[ar:${trackArtist}]\n`;
        lrc += `[al:${track.album?.title || 'Unknown Album'}]\n`;
        lrc += `[by:${lyricsData.lyricsProvider || 'Unknown'}]\n`;
        lrc += '\n';
        lrc += body;

        return lrc;
    }

    downloadLRC(lyricsData, track) {
        const lrcContent = this.generateLRCContent(lyricsData, track);
        if (!lrcContent) {
            alert('No synced lyrics available for this track');
            return;
        }

        const blob = new Blob([lrcContent], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${getTrackArtists(track)} - ${getTrackTitle(track)}.lrc`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    getCurrentLine(currentTime) {
        if (!this.syncedLyrics || this.syncedLyrics.length === 0) return -1;

        let currentIndex = -1;
        for (let i = 0; i < this.syncedLyrics.length; i++) {
            if (currentTime >= this.syncedLyrics[i].time) {
                currentIndex = i;
            } else {
                break;
            }
        }
        return currentIndex;
    }
}

export function createLyricsPanel() {
    const panel = document.createElement('div');
    panel.id = 'lyrics-panel';
    panel.className = 'lyrics-panel hidden';
    panel.innerHTML = `
        <div class="lyrics-header">
            <h3>Lyrics</h3>
            <div class="lyrics-controls">
                <button id="download-lrc-btn" class="btn-icon" title="Download LRC">
                    ${SVG_DOWNLOAD}
                </button>
                <button id="close-lyrics-btn" class="btn-icon" title="Close">
                    ${SVG_CLOSE}
                </button>
            </div>
        </div>
        <div class="lyrics-content">
            <div class="lyrics-loading">Loading lyrics...</div>
        </div>
    `;
    document.body.appendChild(panel);
    return panel;
}

export function showSyncedLyricsPanel(lyricsData, audioPlayer, panel) {
    const content = panel.querySelector('.lyrics-content');

    const syncedLyrics = lyricsData.subtitles
        ? parseSyncedLyricsSimple(lyricsData.subtitles)
        : null;

    if (syncedLyrics && syncedLyrics.length > 0) {
        // Render synced lyrics
        content.innerHTML = '';
        syncedLyrics.forEach((line, index) => {
            const lineEl = document.createElement('p');
            lineEl.className = 'lyrics-line synced-line';
            lineEl.textContent = line.text || '♪';
            lineEl.dataset.index = index;
            lineEl.dataset.time = line.time;
            content.appendChild(lineEl);
        });

        let currentLineIndex = -1;

        const updateLyrics = () => {
            const currentTime = audioPlayer.currentTime;
            const newIndex = getCurrentLineIndex(syncedLyrics, currentTime);

            if (newIndex !== currentLineIndex) {
                currentLineIndex = newIndex;

                content.querySelectorAll('.synced-line').forEach((line, index) => {
                    line.classList.remove('active', 'upcoming', 'past');

                    if (index === currentLineIndex) {
                        line.classList.add('active');
                        // Smooth scroll to active line
                        line.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    } else if (index === currentLineIndex + 1) {
                        line.classList.add('upcoming');
                    } else if (index < currentLineIndex) {
                        line.classList.add('past');
                    }
                });
            }
        };

        // Store the update function so we can remove it later
        panel.lyricsUpdateHandler = updateLyrics;
        audioPlayer.addEventListener('timeupdate', updateLyrics);

        // Initial update
        updateLyrics();
    } else if (lyricsData.lyrics) {
        // Fallback to static lyrics
        const lines = lyricsData.lyrics.split('\n');
        content.innerHTML = lines.map(line =>
            `<p class="lyrics-line">${line || '&nbsp;'}</p>`
        ).join('');
    } else {
        content.innerHTML = '<div class="lyrics-error">No lyrics available</div>';
    }
}

export function clearLyricsPanelSync(audioPlayer, panel) {
    if (panel.lyricsUpdateHandler) {
        audioPlayer.removeEventListener('timeupdate', panel.lyricsUpdateHandler);
        panel.lyricsUpdateHandler = null;
    }
}

export function showKaraokeView(track, lyricsData, audioPlayer) {
    const view = document.createElement('div');
    view.id = 'karaoke-view';
    view.className = 'karaoke-view';

    const syncedLyrics = lyricsData.subtitles
        ? parseSyncedLyricsSimple(lyricsData.subtitles)
        : [];

    view.innerHTML = `
        <div class="karaoke-header">
            <button id="close-karaoke-btn" class="btn-icon">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
            </button>
        </div>
        <div class="karaoke-track-info">
            <div class="karaoke-title">${getTrackTitle(track)}</div>
            <div class="karaoke-artist">${getTrackArtists(track)}</div>
        </div>
        <div class="karaoke-lyrics-container" id="karaoke-lyrics"></div>
    `;

    document.body.appendChild(view);

    const lyricsContainer = view.querySelector('#karaoke-lyrics');
    syncedLyrics.forEach((line, index) => {
        const lineEl = document.createElement('div');
        lineEl.className = 'karaoke-line';
        lineEl.textContent = line.text;
        lineEl.dataset.index = index;
        lineEl.dataset.time = line.time;
        lyricsContainer.appendChild(lineEl);
    });

    let currentLineIndex = -1;

    const updateLyrics = () => {
        const currentTime = audioPlayer.currentTime;
        const newIndex = getCurrentLineIndex(syncedLyrics, currentTime);

        if (newIndex !== currentLineIndex) {
            currentLineIndex = newIndex;

            document.querySelectorAll('.karaoke-line').forEach((line, index) => {
                line.classList.remove('active', 'upcoming', 'past');

                if (index === currentLineIndex) {
                    line.classList.add('active');
                } else if (index === currentLineIndex + 1) {
                    line.classList.add('upcoming');
                } else if (index < currentLineIndex) {
                    line.classList.add('past');
                }
            });

            if (currentLineIndex >= 0) {
                const activeLine = lyricsContainer.children[currentLineIndex];
                if (activeLine) {
                    activeLine.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
            }
        }
    };

    // Use timeupdate event for better sync
    audioPlayer.addEventListener('timeupdate', updateLyrics);

    // Initial update
    updateLyrics();

    view.querySelector('#close-karaoke-btn').addEventListener('click', () => {
        audioPlayer.removeEventListener('timeupdate', updateLyrics);
        view.remove();
    });

    return view;
}

function parseSyncedLyricsSimple(subtitles) {
    const lines = subtitles.split('\n').filter(line => line.trim());
    return lines.map(line => {
        const match = line.match(/\[(\d+):(\d+)\.(\d+)\]\s*(.+)/);
        if (match) {
            const [, minutes, seconds, centiseconds, text] = match;
            const timeInSeconds = parseInt(minutes) * 60 + parseInt(seconds) + parseInt(centiseconds) / 100;
            return { time: timeInSeconds, text };
        }
        return null;
    }).filter(Boolean);
}

function getCurrentLineIndex(syncedLyrics, currentTime) {
    let currentIndex = -1;
    for (let i = 0; i < syncedLyrics.length; i++) {
        if (currentTime >= syncedLyrics[i].time) {
            currentIndex = i;
        } else {
            break;
        }
    }
    return currentIndex;
}
