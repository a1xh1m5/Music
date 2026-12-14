//js/player.js
import { REPEAT_MODE, formatTime, getTrackArtists, getTrackTitle} from './utils.js';
import { queueManager, sourceSettings } from './storage.js';
import { tidalVideoCoverUrl, resolveAnimatedArtwork, playAnimatedArtwork, stopAnimatedArtwork } from './animated-artwork.js';

export class Player {
    constructor(audioElement, api, quality = 'LOSSLESS') {
        this.audio = audioElement;
        this.api = api;
        this.quality = quality;
        this.queue = [];
        this.shuffledQueue = [];
        this.originalQueueBeforeShuffle = [];
        this.currentQueueIndex = -1;
        this.shuffleActive = false;
        this.repeatMode = REPEAT_MODE.OFF;
        this.preloadCache = new Map();
        this.preloadAbortController = null;
        this.currentTrack = null;
        this.shakaPlayer = null;
        this.shakaAttached = false;

        this.loadQueueState();
        this.setupMediaSession();
        
        window.addEventListener('beforeunload', () => {
            this.saveQueueState();
        });
    }

    loadQueueState() {
        const savedState = queueManager.getQueue();
        if (savedState) {
            this.queue = savedState.queue || [];
            this.shuffledQueue = savedState.shuffledQueue || [];
            this.originalQueueBeforeShuffle = savedState.originalQueueBeforeShuffle || [];
            this.currentQueueIndex = savedState.currentQueueIndex ?? -1;
            this.shuffleActive = savedState.shuffleActive || false;
            this.repeatMode = savedState.repeatMode || REPEAT_MODE.OFF;
            
            // Restore current track if queue exists and index is valid
            const currentQueue = this.shuffleActive ? this.shuffledQueue : this.queue;
            if (this.currentQueueIndex >= 0 && this.currentQueueIndex < currentQueue.length) {
                this.currentTrack = currentQueue[this.currentQueueIndex];
                
                // Restore UI
                const track = this.currentTrack;
                const trackTitle = getTrackTitle(track);
                const trackArtists = getTrackArtists(track);

                const coverEl = document.querySelector('.now-playing-bar .cover');
                const titleEl = document.querySelector('.now-playing-bar .title');
                const artistEl = document.querySelector('.now-playing-bar .artist');

                if (coverEl) this.setCoverArt(track.album?.cover ? this.api.getCoverUrl(track.album.cover, '1280') : null, track);
                if (titleEl) titleEl.textContent = trackTitle;
                if (artistEl) artistEl.textContent = trackArtists;
                document.title = `${trackTitle} • ${track.artist?.name || 'Unknown'} — yuke.`;
                this._updateNowPlayingMeta(track);

                this.updatePlayingTrackIndicator();
                this.updateMediaSession(track);
            }
        }
    }

    saveQueueState() {
        queueManager.saveQueue({
            queue: this.queue,
            shuffledQueue: this.shuffledQueue,
            originalQueueBeforeShuffle: this.originalQueueBeforeShuffle,
            currentQueueIndex: this.currentQueueIndex,
            shuffleActive: this.shuffleActive,
            repeatMode: this.repeatMode
        });
    }

    setupMediaSession() {
        if (!('mediaSession' in navigator)) return;

        navigator.mediaSession.setActionHandler('play', () => {
            this.audio.play().catch(console.error);
        });

        navigator.mediaSession.setActionHandler('pause', () => {
            this.audio.pause();
        });

        navigator.mediaSession.setActionHandler('previoustrack', () => {
            this.playPrev();
        });

        navigator.mediaSession.setActionHandler('nexttrack', () => {
            this.playNext();
        });

        navigator.mediaSession.setActionHandler('seekbackward', (details) => {
            const skipTime = details.seekOffset || 10;
            this.seekBackward(skipTime);
        });

        navigator.mediaSession.setActionHandler('seekforward', (details) => {
            const skipTime = details.seekOffset || 10;
            this.seekForward(skipTime);
        });

        navigator.mediaSession.setActionHandler('seekto', (details) => {
            if (details.seekTime !== undefined) {
                this.audio.currentTime = Math.max(0, details.seekTime);
                this.updateMediaSessionPositionState();
            }
        });

        navigator.mediaSession.setActionHandler('stop', () => {
            this.audio.pause();
            this.audio.currentTime = 0;
            this.updateMediaSessionPlaybackState();
        });
    }

    setQuality(quality) {
        this.quality = quality;
    }

    async preloadNextTracks() {
        if (this.preloadAbortController) {
            this.preloadAbortController.abort();
        }

        this.preloadAbortController = new AbortController();
        const currentQueue = this.shuffleActive ? this.shuffledQueue : this.queue;
        const tracksToPreload = [];

        for (let i = 1; i <= 2; i++) {
            const nextIndex = this.currentQueueIndex + i;
            if (nextIndex < currentQueue.length) {
                tracksToPreload.push({ track: currentQueue[nextIndex], index: nextIndex });
            }
        }

        for (const { track } of tracksToPreload) {
            if (this.preloadCache.has(track.id)) continue;
            // Deezer playback decrypts the whole file in-browser; don't
            // pre-download it during the current track.
            if (track.source === 'deezer') continue;
            const trackTitle = getTrackTitle(track);
            try {
                const descriptor = await this.api.resolvePlayback(track, this.quality);

                if (this.preloadAbortController.signal.aborted) break;

                this.preloadCache.set(track.id, descriptor);

                if (descriptor.kind === 'direct' && /^https?:\/\//.test(descriptor.url)) {
                    fetch(descriptor.url, { method: 'HEAD', signal: this.preloadAbortController.signal }).catch(() => {});
                }
            } catch (error) {
                if (error.name !== 'AbortError') {
                    console.debug('Failed to resolve playback for preload:', trackTitle);
                }
            }
        }
    }

    // The now-playing cover is a wrapper: an <img> when artwork exists,
    // otherwise the inline sine-wave placeholder (stroke = currentColor,
    // so it follows the active theme's --primary).
    setCoverArt(url, track = null) {
        const wrap = document.querySelector('.now-playing-bar .cover');
        if (!wrap) return;
        const img = wrap.querySelector('img');
        const videoEl = wrap.querySelector('.cover-video');
        if (videoEl) stopAnimatedArtwork(videoEl);
        wrap.classList.remove('has-video');
        if (!img) return;
        if (url) {
            img.src = url;
            img.hidden = false;
            wrap.classList.add('has-art');
        } else {
            img.hidden = true;
            img.removeAttribute('src');
            wrap.classList.remove('has-art');
        }

        // Animated artwork in the mini-player when the album has any
        const trackForArt = track || this.currentTrack;
        if (videoEl && trackForArt?.album) {
            const album = trackForArt.album;
            const directUrl = album.videoCover ? tidalVideoCoverUrl(album.videoCover) : null;
            const startVideo = async (videoUrl) => {
                if (!videoUrl || this.currentTrack !== trackForArt) return;
                const started = await playAnimatedArtwork(videoEl, videoUrl).catch(() => false);
                if (started && this.currentTrack === trackForArt) {
                    wrap.classList.add('has-video');
                }
            };
            if (directUrl) {
                startVideo(directUrl);
            } else {
                resolveAnimatedArtwork({
                    album,
                    tracks: [trackForArt],
                    tidalBase: sourceSettings.getTidalBase()
                }).then(startVideo).catch(() => {});
            }
        }
    }

    _ensureShaka() {
        if (this.shakaPlayer) return this.shakaPlayer;
        const shaka = window.shaka;
        if (!shaka || !shaka.Player.isBrowserSupported()) return null;
        this.shakaPlayer = new shaka.Player();
        this.shakaPlayer.configure({
            streaming: {
                bufferingGoal: 30,
                rebufferingGoal: 5,
                bufferBehind: 30
            }
        });
        this.shakaPlayer.addEventListener('error', (event) => {
            console.debug('Shaka playback error:', event.detail?.message || event.detail?.code);
        });
        return this.shakaPlayer;
    }

    async _detachShaka() {
        if (this.shakaAttached && this.shakaPlayer) {
            try { await this.shakaPlayer.unload(); } catch {}
            try { await this.shakaPlayer.detach(); } catch {}
            this.shakaAttached = false;
        }
    }

    // Play a resolved descriptor: DASH/HLS goes through Shaka Player,
    // direct URLs (incl. decrypted Deezer blobs) go straight to <audio>.
    async _playDescriptor(descriptor, track) {
        if (descriptor.kind === 'dash' || descriptor.kind === 'hls') {
            const shakaPlayer = this._ensureShaka();
            if (shakaPlayer) {
                if (!this.shakaAttached) {
                    await shakaPlayer.attach(this.audio);
                    this.shakaAttached = true;
                }
                await shakaPlayer.load(descriptor.url);
                await this.audio.play();
                return;
            }
            // No Shaka available: fall back to the legacy direct stream
            // (BTS URL or concatenated DASH segments as a blob).
            const streamUrl = await this.api.getStreamUrl(track, this.quality);
            await this._detachShaka();
            this.audio.src = streamUrl;
            await this.audio.play();
            return;
        }

        await this._detachShaka();
        this.audio.src = descriptor.url;
        await this.audio.play();
    }

    _updateNowPlayingMeta(track, sourceOverride) {
        const sourceEl = document.getElementById('np-source');
        const qualityEl = document.getElementById('np-quality');
        const albumEl = document.getElementById('np-album');
        const source = sourceOverride || track?.source;
        if (sourceEl) {
            if (source) {
                sourceEl.hidden = false;
                sourceEl.textContent = source === 'deezer' ? 'Deezer' : 'Tidal';
                sourceEl.className = `source-badge ${source}`;
            } else {
                sourceEl.hidden = true;
                sourceEl.textContent = '';
            }
        }
        if (qualityEl) {
            const qualityLabels = {
                DOLBY_ATMOS: 'Atmos',
                HI_RES_LOSSLESS: 'Hi-Res',
                LOSSLESS: 'Lossless',
                HIGH: 'AAC 320',
                LOW: 'AAC 96'
            };
            qualityEl.textContent = source === 'deezer' ? '' : (qualityLabels[this.quality] || this.quality || '');
        }
        if (albumEl) {
            albumEl.textContent = track?.album?.title || '';
        }
    }

    async playTrackFromQueue() {
        const currentQueue = this.shuffleActive ? this.shuffledQueue : this.queue;
        if (this.currentQueueIndex < 0 || this.currentQueueIndex >= currentQueue.length) {
            return;
        }

        this.saveQueueState();

        const track = currentQueue[this.currentQueueIndex];
        this.currentTrack = track;

        const trackTitle = getTrackTitle(track);
        const trackArtists = getTrackArtists(track);

        this.setCoverArt(track.album?.cover ? this.api.getCoverUrl(track.album.cover, '1280') : null, track);
        document.querySelector('.now-playing-bar .title').textContent = trackTitle;
        document.querySelector('.now-playing-bar .artist').textContent = trackArtists;
        document.title = `${trackTitle} • ${track.artist?.name || 'Unknown'} — yuke.`;

        this.updatePlayingTrackIndicator();
        this.updateMediaSession(track);

        try {
            let descriptor;

            if (this.preloadCache.has(track.id)) {
                descriptor = this.preloadCache.get(track.id);
            } else {
                const resolveOptions = this._forceSource ? { onlySource: this._forceSource } : {};
                this._forceSource = null;
                descriptor = await this.api.resolvePlayback(track, this.quality, resolveOptions);
            }

            await this._playDescriptor(descriptor, track);
            this.currentPlaybackSource = descriptor.source || track.source || null;
            this._updateNowPlayingMeta(track, this.currentPlaybackSource);

            this.updateMediaSessionPlaybackState();
            this.preloadNextTracks();
        } catch (error) {
            // The resolved stream turned out to be unplayable in-browser
            // (e.g. encrypted Deezer CDN bytes): try the same song on
            // the other source before giving up, once per track.
            if (!track._fallbackTried) {
                track._fallbackTried = true;
                try {
                    const otherSource = track.source === 'deezer' ? 'tidal' : 'deezer';
                    const fallback = await this.api.resolvePlayback(track, this.quality, { onlySource: otherSource });
                    if (fallback) {
                        await this._playDescriptor(fallback, track);
                        this.currentPlaybackSource = fallback.source || track.source || null;
                        this._updateNowPlayingMeta(track, this.currentPlaybackSource);
                        document.querySelector('.now-playing-bar .title').textContent = trackTitle;
                        document.querySelector('.now-playing-bar .artist').textContent = trackArtists;
                        this.updateMediaSessionPlaybackState();
                        this.preloadNextTracks();
                        return;
                    }
                } catch {}
            }
            console.error(`Could not play track: ${trackTitle}`, error);
            document.querySelector('.now-playing-bar .title').textContent = `Error: ${trackTitle}`;
            document.querySelector('.now-playing-bar .artist').textContent = error.message || 'Could not load track';
        }
    }

    playTrackObject(track, options = {}) {
        if (!track) return;
        this._forceSource = options.onlySource || null;
        this.currentPlaybackSource = options.onlySource || track.source || null;
        this.queue = [track];
        this.shuffledQueue = [track];
        this.originalQueueBeforeShuffle = [track];
        this.shuffleActive = false;
        this.currentQueueIndex = 0;
        this.preloadCache.delete(track.id);
        this.saveQueueState();
        this.playTrackFromQueue();
    }

    playAtIndex(index) {
        const currentQueue = this.shuffleActive ? this.shuffledQueue : this.queue;
        if (index >= 0 && index < currentQueue.length) {
            this.currentQueueIndex = index;
            this.playTrackFromQueue();
        }
    }

    playNext() {
        const currentQueue = this.shuffleActive ? this.shuffledQueue : this.queue;
        const isLastTrack = this.currentQueueIndex >= currentQueue.length - 1;

        if (this.repeatMode === REPEAT_MODE.ONE) {
            this.audio.currentTime = 0;
            this.audio.play();
            return;
        }

        if (!isLastTrack) {
            this.currentQueueIndex++;
        } else if (this.repeatMode === REPEAT_MODE.ALL) {
            this.currentQueueIndex = 0;
        } else {
            return;
        }

        this.playTrackFromQueue();
    }

    playPrev() {
        if (this.audio.currentTime > 3) {
            this.audio.currentTime = 0;
            this.updateMediaSessionPositionState();
        } else if (this.currentQueueIndex > 0) {
            this.currentQueueIndex--;
            this.playTrackFromQueue();
        }
    }

    handlePlayPause() {
        if (!this.currentTrack) return;
        // With Shaka/MSE attached, audio.src is empty even while playing,
        // so infer "has media" from the Shaka attachment / readyState.
        const hasMedia = this.shakaAttached || !!this.audio.src || this.audio.readyState > 0;
        if (!hasMedia || (this.audio.error && !this.shakaAttached)) {
            this.playTrackFromQueue();
            return;
        }

        if (this.audio.paused) {
            this.audio.play().catch(e => {
                if (e.name === 'NotAllowedError' || e.name === 'AbortError') return;
                console.error("Play failed, reloading track:", e);
                if (this.currentTrack) {
                    this.playTrackFromQueue();
                }
            });
        } else {
            this.audio.pause();
            this.saveQueueState();
        }
    }

    seekBackward(seconds = 10) {
        const newTime = Math.max(0, this.audio.currentTime - seconds);
        this.audio.currentTime = newTime;
        this.updateMediaSessionPositionState();
    }

    seekForward(seconds = 10) {
        const duration = this.audio.duration || 0;
        const newTime = Math.min(duration, this.audio.currentTime + seconds);
        this.audio.currentTime = newTime;
        this.updateMediaSessionPositionState();
    }

    toggleShuffle() {
        this.shuffleActive = !this.shuffleActive;

        if (this.shuffleActive) {
            this.originalQueueBeforeShuffle = [...this.queue];
            const currentTrack = this.queue[this.currentQueueIndex];
            this.shuffledQueue = [...this.queue].sort(() => Math.random() - 0.5);
            this.currentQueueIndex = this.shuffledQueue.findIndex(t => t.id === currentTrack?.id);

            if (this.currentQueueIndex === -1 && currentTrack) {
                this.shuffledQueue.unshift(currentTrack);
                this.currentQueueIndex = 0;
            }
        } else {
            const currentTrack = this.shuffledQueue[this.currentQueueIndex];
            this.queue = [...this.originalQueueBeforeShuffle];
            this.currentQueueIndex = this.queue.findIndex(t => t.id === currentTrack?.id);
        }

        this.preloadCache.clear();
        this.preloadNextTracks();
        this.saveQueueState();
    }

    toggleRepeat() {
        this.repeatMode = (this.repeatMode + 1) % 3;
        this.saveQueueState();
        return this.repeatMode;
    }

    setQueue(tracks, startIndex = 0) {
        this.queue = tracks;
        this.currentQueueIndex = startIndex;
        this.shuffleActive = false;
        this.preloadCache.clear();
        this.saveQueueState();
    }

    addToQueue(track) {
        this.queue.push(track);

        if (!this.currentTrack || this.currentQueueIndex === -1) {
            this.currentQueueIndex = this.queue.length - 1;
            this.playTrackFromQueue();
        }
        this.saveQueueState();
    }

    addNextToQueue(track) {
        const currentQueue = this.shuffleActive ? this.shuffledQueue : this.queue;
        const insertIndex = this.currentQueueIndex + 1;
        
        // Insert after current track
        currentQueue.splice(insertIndex, 0, track);
        
        // If we are shuffling, we might want to also add it to the original queue for consistency, 
        // though syncing that is tricky. The standard logic often just appends to the active queue view.
        if (this.shuffleActive) {
             this.originalQueueBeforeShuffle.push(track); // Just append to end of main list? Or logic needed.
             // Simplest is to just modify the active playing queue.
        } else {
             // In linear mode, `currentQueue` IS `this.queue`
        }

        this.saveQueueState();
        this.preloadNextTracks(); // Update preload since next track changed
    }

    removeFromQueue(index) {
        const currentQueue = this.shuffleActive ? this.shuffledQueue : this.queue;

        if (index < 0 || index >= currentQueue.length) return;

        if (this.shuffleActive) {
            this.shuffledQueue.splice(index, 1);
        } else {
            this.queue.splice(index, 1);
        }

        if (index < this.currentQueueIndex) {
            this.currentQueueIndex--;
        } else if (index === this.currentQueueIndex) {
            if (currentQueue.length > 0) {
                this.playTrackFromQueue();
            }
        }
        this.saveQueueState();
    }

    moveInQueue(fromIndex, toIndex) {
        const currentQueue = this.shuffleActive ? this.shuffledQueue : this.queue;

        if (fromIndex < 0 || fromIndex >= currentQueue.length) return;
        if (toIndex < 0 || toIndex >= currentQueue.length) return;

        const [track] = currentQueue.splice(fromIndex, 1);
        currentQueue.splice(toIndex, 0, track);

        if (this.currentQueueIndex === fromIndex) {
            this.currentQueueIndex = toIndex;
        } else if (fromIndex < this.currentQueueIndex && toIndex >= this.currentQueueIndex) {
            this.currentQueueIndex--;
        } else if (fromIndex > this.currentQueueIndex && toIndex <= this.currentQueueIndex) {
            this.currentQueueIndex++;
        }
        this.saveQueueState();
    }

    getCurrentQueue() {
        return this.shuffleActive ? this.shuffledQueue : this.queue;
    }

    getNextTrack() {
        const currentQueue = this.getCurrentQueue();
        if (this.currentQueueIndex === -1 || currentQueue.length === 0) return null;

        const nextIndex = this.currentQueueIndex + 1;
        if (nextIndex < currentQueue.length) {
            return currentQueue[nextIndex];
        } else if (this.repeatMode === REPEAT_MODE.ALL) {
            return currentQueue[0];
        }
        return null;
    }

    updatePlayingTrackIndicator() {
        const currentTrack = this.getCurrentQueue()[this.currentQueueIndex];
        document.querySelectorAll('.track-item').forEach(item => {
            item.classList.toggle('playing',
                currentTrack && item.dataset.trackId == currentTrack.id
            );
        });
    }

    updateMediaSession(track) {
        if (!('mediaSession' in navigator)) return;

        const artwork = [];
        const sizes = ['1280'];
        const coverId = track.album?.cover;
        const trackTitle = getTrackTitle(track);

        if (coverId) {
            sizes.forEach(size => {
                artwork.push({
                    src: this.api.getCoverUrl(coverId, size),
                    sizes: `${size}x${size}`,
                    type: 'image/jpeg'
                });
            });
        }

        navigator.mediaSession.metadata = new MediaMetadata({
            title: trackTitle || 'Unknown Title',
            artist: track.artist?.name || 'Unknown Artist',
            album: track.album?.title || 'Unknown Album',
            artwork: artwork.length > 0 ? artwork : undefined
        });

        this.updateMediaSessionPlaybackState();
        this.updateMediaSessionPositionState();
    }

    updateMediaSessionPlaybackState() {
        if (!('mediaSession' in navigator)) return;
        navigator.mediaSession.playbackState = this.audio.paused ? 'paused' : 'playing';
    }

    updateMediaSessionPositionState() {
        if (!('mediaSession' in navigator)) return;
        if (!('setPositionState' in navigator.mediaSession)) return;

        const duration = this.audio.duration;

        if (!duration || isNaN(duration) || !isFinite(duration)) {
            return;
        }

        try {
            navigator.mediaSession.setPositionState({
                duration: duration,
                playbackRate: this.audio.playbackRate || 1,
                position: Math.min(this.audio.currentTime, duration)
            });
        } catch (error) {
            console.debug('Failed to update Media Session position:', error);
        }
    }
}
