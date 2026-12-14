//js/events.js
import { SVG_PLAY, SVG_PAUSE, SVG_VOLUME, SVG_MUTE, REPEAT_MODE, trackDataStore, RATE_LIMIT_ERROR_MESSAGE, buildTrackFilename } from './utils.js';
import { lastFMStorage } from './storage.js';
import { addDownloadTask, updateDownloadProgress, completeDownloadTask, showNotification, downloadTrackWithMetadata } from './downloads.js';
import { lyricsSettings } from './storage.js';
import { updateTabTitle } from './router.js';

export function initializePlayerEvents(player, audioPlayer, scrobbler) {
    const playPauseBtn = document.querySelector('.play-pause-btn');
    const nextBtn = document.getElementById('next-btn');
    const prevBtn = document.getElementById('prev-btn');
    const shuffleBtn = document.getElementById('shuffle-btn');
    const repeatBtn = document.getElementById('repeat-btn');

    // Sync UI with player state on load
    if (player.shuffleActive) {
        shuffleBtn.classList.add('active');
    }

    if (player.repeatMode !== REPEAT_MODE.OFF) {
        repeatBtn.classList.add('active');
        if (player.repeatMode === REPEAT_MODE.ONE) {
            repeatBtn.classList.add('repeat-one');
        }
        repeatBtn.title = player.repeatMode === REPEAT_MODE.ALL ? 'Repeat Queue' : 'Repeat One';
    } else {
        repeatBtn.title = 'Repeat';
    }

    audioPlayer.addEventListener('play', () => {
        if (scrobbler.isAuthenticated() && lastFMStorage.isEnabled() && player.currentTrack) {
            scrobbler.updateNowPlaying(player.currentTrack);
        }
        playPauseBtn.innerHTML = SVG_PAUSE;
        player.updateMediaSessionPlaybackState();
        player.updateMediaSessionPositionState();
        updateTabTitle(player);
    });

    audioPlayer.addEventListener('playing', () => {
        player.updateMediaSessionPlaybackState();
        player.updateMediaSessionPositionState();
    });

    audioPlayer.addEventListener('pause', () => {
        playPauseBtn.innerHTML = SVG_PLAY;
        player.updateMediaSessionPlaybackState();
        player.updateMediaSessionPositionState();
    });

    audioPlayer.addEventListener('ended', () => {
        player.playNext();
    });

    audioPlayer.addEventListener('timeupdate', () => {
        const { currentTime, duration } = audioPlayer;
        if (duration) {
            const progressFill = document.getElementById('progress-fill');
            const currentTimeEl = document.getElementById('current-time');
            progressFill.style.width = `${(currentTime / duration) * 100}%`;
            currentTimeEl.textContent = formatTime(currentTime);
        }
    });

    audioPlayer.addEventListener('loadedmetadata', () => {
        const totalDurationEl = document.getElementById('total-duration');
        totalDurationEl.textContent = formatTime(audioPlayer.duration);
        player.updateMediaSessionPositionState();
    });

    audioPlayer.addEventListener('error', (e) => {
        console.error('Audio playback error:', e);
        document.querySelector('.now-playing-bar .artist').textContent = 'Playback error. Try another track.';
        playPauseBtn.innerHTML = SVG_PLAY;
    });

    playPauseBtn.addEventListener('click', () => player.handlePlayPause());
    document.getElementById('lyrics-btn')?.addEventListener('click', () => {
        window.dispatchEvent(new CustomEvent('yuke:open-side-panel', { detail: { tab: 'lyrics', toggle: true } }));
    });
    nextBtn.addEventListener('click', () => player.playNext());
    prevBtn.addEventListener('click', () => player.playPrev());

    shuffleBtn.addEventListener('click', () => {
        player.toggleShuffle();
        shuffleBtn.classList.toggle('active', player.shuffleActive);
        renderQueue(player);
    });

    repeatBtn.addEventListener('click', () => {
        const mode = player.toggleRepeat();
        repeatBtn.classList.toggle('active', mode !== REPEAT_MODE.OFF);
        repeatBtn.classList.toggle('repeat-one', mode === REPEAT_MODE.ONE);
        repeatBtn.title = mode === REPEAT_MODE.OFF
            ? 'Repeat'
            : (mode === REPEAT_MODE.ALL ? 'Repeat Queue' : 'Repeat One');
    });

    // Volume controls
    const volumeBar = document.getElementById('volume-bar');
    const volumeFill = document.getElementById('volume-fill');
    const volumeBtn = document.getElementById('volume-btn');

    const updateVolumeUI = () => {
        const { volume, muted } = audioPlayer;
        volumeBtn.innerHTML = (muted || volume === 0) ? SVG_MUTE : SVG_VOLUME;
        const effectiveVolume = muted ? 0 : volume * 100;
        volumeFill.style.setProperty('--volume-level', `${effectiveVolume}%`);
        volumeFill.style.width = `${effectiveVolume}%`;
    };

    volumeBtn.addEventListener('click', () => {
        audioPlayer.muted = !audioPlayer.muted;
        localStorage.setItem('muted', audioPlayer.muted);
    });

    audioPlayer.addEventListener('volumechange', updateVolumeUI);

    // Initialize volume and mute from localStorage
    const savedVolume = parseFloat(localStorage.getItem('volume') || '0.7');
    const savedMuted = localStorage.getItem('muted') === 'true';

    audioPlayer.volume = savedVolume;
    audioPlayer.muted = savedMuted;

    volumeFill.style.width = `${savedVolume * 100}%`;
    volumeBar.style.setProperty('--volume-level', `${savedVolume * 100}%`);
    updateVolumeUI();

    initializeSmoothSliders(audioPlayer, player);
}

function initializeSmoothSliders(audioPlayer, player) {
    const progressBar = document.getElementById('progress-bar');
    const progressFill = document.getElementById('progress-fill');
    const currentTimeEl = document.getElementById('current-time');
    const totalDurationEl = document.getElementById('total-duration');
    const volumeBar = document.getElementById('volume-bar');
    const volumeFill = document.getElementById('volume-fill');
    const fsBar = document.getElementById('fs-progress-bar');
    const fsFill = document.getElementById('fs-progress-fill');
    const fsCurrentEl = document.getElementById('fs-current-time');
    const fsRemainingEl = document.getElementById('fs-remaining-time');

    let scrubbing = false;
    let scrubPosition = 0;
    let isAdjustingVolume = false;

    const ratioOf = (bar, clientX) => {
        const rect = bar.getBoundingClientRect();
        if (!rect.width) return 0;
        return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    };

    const renderProgress = (position, seconds) => {
        if (progressFill) progressFill.style.width = `${position * 100}%`;
        if (currentTimeEl) currentTimeEl.textContent = formatTime(seconds);
        if (fsFill) fsFill.style.width = `${position * 100}%`;
        if (fsCurrentEl) fsCurrentEl.textContent = formatTime(seconds);
        if (fsRemainingEl && isFinite(audioPlayer.duration)) {
            fsRemainingEl.textContent = '-' + formatTime(Math.max(0, audioPlayer.duration - seconds));
        }
    };

    // rAF-driven smooth progress (timeupdate only fires ~4Hz)
    const tick = () => {
        if (!scrubbing && isFinite(audioPlayer.duration) && audioPlayer.duration > 0) {
            renderProgress(audioPlayer.currentTime / audioPlayer.duration, audioPlayer.currentTime);
            if (totalDurationEl) totalDurationEl.textContent = formatTime(audioPlayer.duration);
        }
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);

    const bindSeekbar = (bar) => {
        if (!bar) return;
        bar.addEventListener('pointerdown', (e) => {
            if (!isFinite(audioPlayer.duration) || audioPlayer.duration <= 0) return;
            scrubbing = true;
            try { bar.setPointerCapture(e.pointerId); } catch {}
            scrubPosition = ratioOf(bar, e.clientX);
            bar.classList.add('scrubbing');
            renderProgress(scrubPosition, scrubPosition * audioPlayer.duration);
            e.preventDefault();
        });
        bar.addEventListener('pointermove', (e) => {
            if (!scrubbing) return;
            scrubPosition = ratioOf(bar, e.clientX);
            renderProgress(scrubPosition, scrubPosition * audioPlayer.duration);
        });
        const commit = (e) => {
            if (!scrubbing) return;
            scrubbing = false;
            bar.classList.remove('scrubbing');
            if (isFinite(audioPlayer.duration) && audioPlayer.duration > 0) {
                // seek once, on release - no stutter during the drag
                audioPlayer.currentTime = scrubPosition * audioPlayer.duration;
                player.updateMediaSessionPositionState?.();
            }
        };
        bar.addEventListener('pointerup', commit);
        bar.addEventListener('pointercancel', commit);
    };
    bindSeekbar(progressBar);
    bindSeekbar(fsBar);

    const setVolume = (position) => {
        audioPlayer.volume = position;
        if (volumeFill) volumeFill.style.width = `${position * 100}%`;
        if (volumeBar) volumeBar.style.setProperty('--volume-level', `${position * 100}%`);
        try { localStorage.setItem('volume', String(position)); } catch {}
        const fsVolume = document.getElementById('fs-volume');
        if (fsVolume && document.activeElement !== fsVolume) fsVolume.value = String(position);
    };

    if (volumeBar) {
        volumeBar.addEventListener('pointerdown', (e) => {
            isAdjustingVolume = true;
            try { volumeBar.setPointerCapture(e.pointerId); } catch {}
            setVolume(ratioOf(volumeBar, e.clientX));
            e.preventDefault();
        });
        volumeBar.addEventListener('pointermove', (e) => {
            if (isAdjustingVolume) setVolume(ratioOf(volumeBar, e.clientX));
        });
        const endVolume = () => { isAdjustingVolume = false; };
        volumeBar.addEventListener('pointerup', endVolume);
        volumeBar.addEventListener('pointercancel', endVolume);
    }
}

export function initializeTrackInteractions(player, api, mainContent, contextMenu, lyricsManager) {
    let contextTrack = null;

    mainContent.addEventListener('click', e => {
        const actionBtn = e.target.closest('.track-action-btn');
        if (actionBtn) {
            e.stopPropagation();
            const trackItem = actionBtn.closest('.track-item');
            if (trackItem) {
                const track = trackDataStore.get(trackItem);
                const action = actionBtn.dataset.action;
                
                if (action === 'add-to-queue' && track) {
                    player.addToQueue(track);
                    renderQueue(player);
                    showNotification(`Added to queue: ${track.title}`);
                } else if (action === 'play-next' && track) {
                    player.addNextToQueue(track);
                    renderQueue(player);
                    showNotification(`Playing next: ${track.title}`);
                } else if (action === 'download' && track) {
                    handleDownload(track, player, api);
                }
            }
            return;
        }

        const menuBtn = e.target.closest('.track-menu-btn');
        if (menuBtn) {
            e.stopPropagation();
            const trackItem = menuBtn.closest('.track-item');
            if (trackItem && !trackItem.dataset.queueIndex) {
                contextTrack = trackDataStore.get(trackItem);
                if (contextTrack) {
                    const rect = menuBtn.getBoundingClientRect();
                    positionMenu(contextMenu, rect.left, rect.bottom + 5, rect);
                }
            }
            return;
        }

        const trackItem = e.target.closest('.track-item');
        if (trackItem && !trackItem.dataset.queueIndex) {
            const parentList = trackItem.closest('.track-list');
            const allTrackElements = Array.from(parentList.querySelectorAll('.track-item'));
            const trackList = allTrackElements.map(el => trackDataStore.get(el)).filter(Boolean);

            if (trackList.length > 0) {
                const clickedTrackId = trackItem.dataset.trackId;
                const startIndex = trackList.findIndex(t => t.id == clickedTrackId);

                player.setQueue(trackList, startIndex);
                document.getElementById('shuffle-btn').classList.remove('active');
                player.playTrackFromQueue();
            }
        }
    });

    mainContent.addEventListener('contextmenu', e => {
        const trackItem = e.target.closest('.track-item');
        if (trackItem && !trackItem.dataset.queueIndex) {
            e.preventDefault();
            contextTrack = trackDataStore.get(trackItem);

            if (contextTrack) {
                positionMenu(contextMenu, e.pageX, e.pageY);
            }
        }
    });

    document.addEventListener('click', () => {
        contextMenu.style.display = 'none';
    });

    contextMenu.addEventListener('click', async e => {
        e.stopPropagation();
        const action = e.target.dataset.action;

        if (action === 'play-next' && contextTrack) {
            player.addNextToQueue(contextTrack);
            renderQueue(player);
            showNotification(`Playing next: ${contextTrack.title}`);
        } else if (action === 'add-to-queue' && contextTrack) {
            player.addToQueue(contextTrack);
            renderQueue(player);
            showNotification(`Added to queue: ${contextTrack.title}`);
        } else if (action === 'download' && contextTrack) {
            await downloadTrackWithMetadata(contextTrack, player.quality, api, lyricsManager);
        } else if (action === 'play-deezer' && contextTrack) {
            try {
                const deezerTrack = await api.resolveDeezerVersion(contextTrack);
                showNotification(`Playing on Deezer: ${deezerTrack.title}`);
                player.playTrackObject(deezerTrack, { onlySource: 'deezer' });
            } catch (error) {
                showNotification(error.message || 'Could not find this track on Deezer');
            }
        } else if (action === 'add-to-library' && contextTrack) {
            window.dispatchEvent(new CustomEvent('yuke:add-to-library', { detail: { track: contextTrack } }));
        }

        contextMenu.style.display = 'none';
    });

    // Now playing bar interactions
    document.querySelector('.now-playing-bar .title').addEventListener('click', () => {
        const track = player.currentTrack;
        if (track?.album?.id) {
            window.location.hash = `#album/${track.album.id}`;
        }
    });

    document.querySelector('.now-playing-bar .artist').addEventListener('click', () => {
        const track = player.currentTrack;
        if (track?.artist?.id) {
            window.location.hash = `#artist/${track.artist.id}`;
        }
    });
}

function renderQueue(player) {
    // This will be called from queue module
    if (window.renderQueueFunction) {
        window.renderQueueFunction();
    }
}

function formatTime(seconds) {
    if (isNaN(seconds)) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
}

function positionMenu(menu, x, y, anchorRect = null) {
    // Temporarily show to measure dimensions
    menu.style.visibility = 'hidden';
    menu.style.display = 'block';
    
    const menuWidth = menu.offsetWidth;
    const menuHeight = menu.offsetHeight;
    const windowWidth = window.innerWidth;
    const windowHeight = window.innerHeight;
    
    let left = x;
    let top = y;

    if (anchorRect) {
        // Adjust horizontal position if it overflows right
        if (left + menuWidth > windowWidth - 10) { // 10px buffer
            left = anchorRect.right - menuWidth;
            if (left < 10) left = 10;
        }
        // Adjust vertical position if it overflows bottom
        if (top + menuHeight > windowHeight - 10) {
            top = anchorRect.top - menuHeight - 5;
        }
    } else {
        // Adjust horizontal position if it overflows right
        if (left + menuWidth > windowWidth - 10) {
            left = windowWidth - menuWidth - 10;
        }
        // Adjust vertical position if it overflows bottom
        if (top + menuHeight > windowHeight - 10) {
            top = y - menuHeight;
        }
    }

    menu.style.top = `${top}px`;
    menu.style.left = `${left}px`;
    menu.style.visibility = 'visible';
}

async function handleDownload(track, player, api) {
    const quality = player.quality;
    const filename = buildTrackFilename(track, quality);

    try {
        const { taskEl, abortController } = addDownloadTask(
            track.id,
            track,
            filename,
            api
        );

        await api.downloadTrack(track, quality, filename, {
            signal: abortController.signal,
            onProgress: (progress) => {
                updateDownloadProgress(track.id, progress);
            }
        });

        completeDownloadTask(track.id, true);
    } catch (error) {
        if (error.name !== 'AbortError') {
            const errorMsg = error.message === RATE_LIMIT_ERROR_MESSAGE
                ? error.message
                : 'Download failed. Please try again.';
            completeDownloadTask(track.id, false, errorMsg);
        }
    }
}
