//js/settings
import { themeManager, lastFMStorage, nowPlayingSettings, lyricsSettings, backgroundSettings, trackListSettings, sourceSettings } from './storage.js';

export function initializeSettings(scrobbler, player, api, ui) {
    const lastfmConnectBtn = document.getElementById('lastfm-connect-btn');
    const lastfmStatus = document.getElementById('lastfm-status');
    const lastfmToggle = document.getElementById('lastfm-toggle');
    const lastfmToggleSetting = document.getElementById('lastfm-toggle-setting');

    function updateLastFMUI() {
        if (scrobbler.isAuthenticated()) {
            lastfmStatus.textContent = `Connected as ${scrobbler.username}`;
            lastfmConnectBtn.textContent = 'Disconnect';
            lastfmConnectBtn.classList.add('danger');
            lastfmToggleSetting.style.display = 'flex';
            lastfmToggle.checked = lastFMStorage.isEnabled();
        } else {
            lastfmStatus.textContent = 'Connect your Last.fm account to scrobble tracks';
            lastfmConnectBtn.textContent = 'Connect Last.fm';
            lastfmConnectBtn.classList.remove('danger');
            lastfmToggleSetting.style.display = 'none';
        }
    }

    updateLastFMUI();

    lastfmConnectBtn?.addEventListener('click', async () => {
        if (scrobbler.isAuthenticated()) {
            if (confirm('Disconnect from Last.fm?')) {
                scrobbler.disconnect();
                updateLastFMUI();
            }
            return;
        }

        const authWindow = window.open('', '_blank');
        lastfmConnectBtn.disabled = true;
        lastfmConnectBtn.textContent = 'Opening Last.fm...';

        try {
            const { token, url } = await scrobbler.getAuthUrl();

            if (authWindow) {
                authWindow.location.href = url;
            } else {
                alert('Popup blocked! Please allow popups.');
                lastfmConnectBtn.textContent = 'Connect Last.fm';
                lastfmConnectBtn.disabled = false;
                return;
            }

            lastfmConnectBtn.textContent = 'Waiting for authorization...';

            let attempts = 0;
            const maxAttempts = 30;

            const checkAuth = setInterval(async () => {
                attempts++;

                if (attempts > maxAttempts) {
                    clearInterval(checkAuth);
                    lastfmConnectBtn.textContent = 'Connect Last.fm';
                    lastfmConnectBtn.disabled = false;
                    if (authWindow && !authWindow.closed) authWindow.close();
                    alert('Authorization timed out. Please try again.');
                    return;
                }

                try {
                    const result = await scrobbler.completeAuthentication(token);

                    if (result.success) {
                        clearInterval(checkAuth);
                        if (authWindow && !authWindow.closed) authWindow.close();
                        updateLastFMUI();
                        lastfmConnectBtn.disabled = false;
                        lastFMStorage.setEnabled(true);
                        lastfmToggle.checked = true;
                        alert(`Successfully connected to Last.fm as ${result.username}!`);
                    }
                } catch (e) {
                    // Still waiting
                }
            }, 2000);

        } catch (error) {
            console.error('Last.fm connection failed:', error);
            alert('Failed to connect to Last.fm: ' + error.message);
            lastfmConnectBtn.textContent = 'Connect Last.fm';
            lastfmConnectBtn.disabled = false;
            if (authWindow && !authWindow.closed) authWindow.close();
        }
    });

    lastfmToggle?.addEventListener('change', (e) => {
        lastFMStorage.setEnabled(e.target.checked);
    });

    // Theme picker
    const themePicker = document.getElementById('theme-picker');
    const currentTheme = themeManager.getTheme();

    themePicker.querySelectorAll('.theme-option').forEach(option => {
        if (option.dataset.theme === currentTheme) {
            option.classList.add('active');
        }

        option.addEventListener('click', () => {
            const theme = option.dataset.theme;

            themePicker.querySelectorAll('.theme-option').forEach(opt => opt.classList.remove('active'));
            option.classList.add('active');

            if (theme === 'custom') {
                document.getElementById('custom-theme-editor').classList.add('show');
                renderCustomThemeEditor();
            } else {
                document.getElementById('custom-theme-editor').classList.remove('show');
                themeManager.setTheme(theme);
            }
        });
    });

    function renderCustomThemeEditor() {
        const grid = document.getElementById('theme-color-grid');
        const customTheme = themeManager.getCustomTheme() || {
            background: '#000000',
            foreground: '#fafafa',
            primary: '#ffffff',
            secondary: '#27272a',
            muted: '#27272a',
            border: '#27272a',
            highlight: '#ffffff'
        };

        grid.innerHTML = Object.entries(customTheme).map(([key, value]) => `
            <div class="theme-color-input">
                <label>${key}</label>
                <input type="color" data-color="${key}" value="${value}">
            </div>
        `).join('');
    }

    document.getElementById('apply-custom-theme')?.addEventListener('click', () => {
        const colors = {};
        document.querySelectorAll('#theme-color-grid input[type="color"]').forEach(input => {
            colors[input.dataset.color] = input.value;
        });
        themeManager.setCustomTheme(colors);
    });

    document.getElementById('reset-custom-theme')?.addEventListener('click', () => {
        renderCustomThemeEditor();
    });

    // Quality setting
    const qualitySetting = document.getElementById('quality-setting');
    if (qualitySetting) {
        const savedQuality = localStorage.getItem('playback-quality') || 'LOSSLESS';
        qualitySetting.value = savedQuality;
        player.setQuality(savedQuality);

        qualitySetting.addEventListener('change', (e) => {
            const newQuality = e.target.value;
            player.setQuality(newQuality);
            localStorage.setItem('playback-quality', newQuality);
        });
    }

    // Now Playing Mode
    const nowPlayingMode = document.getElementById('now-playing-mode');
    if (nowPlayingMode) {
        nowPlayingMode.value = nowPlayingSettings.getMode();
        nowPlayingMode.addEventListener('change', (e) => {
            nowPlayingSettings.setMode(e.target.value);
        });
    }

    // Track List Actions Mode
    const trackListActionsMode = document.getElementById('track-list-actions-mode');
    if (trackListActionsMode) {
        trackListActionsMode.value = trackListSettings.getMode();
        trackListActionsMode.addEventListener('change', (e) => {
            trackListSettings.setMode(e.target.value);
        });
    }

    // Download Lyrics Toggle
    const downloadLyricsToggle = document.getElementById('download-lyrics-toggle');
    if (downloadLyricsToggle) {
        downloadLyricsToggle.checked = lyricsSettings.shouldDownloadLyrics();
        downloadLyricsToggle.addEventListener('change', (e) => {
            lyricsSettings.setDownloadLyrics(e.target.checked);
        });
    }

    // Album Background Toggle
    const albumBackgroundToggle = document.getElementById('album-background-toggle');
    if (albumBackgroundToggle) {
        albumBackgroundToggle.checked = backgroundSettings.isEnabled();
        albumBackgroundToggle.addEventListener('change', (e) => {
            backgroundSettings.setEnabled(e.target.checked);
        });
    }

    // Filename template setting
    const filenameTemplate = document.getElementById('filename-template');
    if (filenameTemplate) {
        filenameTemplate.value = localStorage.getItem('filename-template') || '{trackNumber} - {artist} - {title}';
        filenameTemplate.addEventListener('change', (e) => {
            localStorage.setItem('filename-template', e.target.value);
        });
    }

    // ZIP folder template
    const zipFolderTemplate = document.getElementById('zip-folder-template');
    if (zipFolderTemplate) {
        zipFolderTemplate.value = localStorage.getItem('zip-folder-template') || '{albumTitle} - {albumArtist} - yuke';
        zipFolderTemplate.addEventListener('change', (e) => {
            localStorage.setItem('zip-folder-template', e.target.value);
        });
    }

    // Source settings (TIDAL Hi-Fi instance + Deezer worker + mode)
    const sourceModeSetting = document.getElementById('source-mode-setting');
    const tidalManifestSetting = document.getElementById('tidal-manifest-setting');
    const tidalInstanceInput = document.getElementById('tidal-instance-input');
    const deezerInstanceInput = document.getElementById('deezer-instance-input');
    const sourceStatusEl = document.getElementById('source-status');
    const refreshSourcesBtn = document.getElementById('refresh-sources-btn');

    async function probeSource(label, base, path) {
        if (!base) return `${label}: not configured`;
        const host = base.replace(/^https?:\/\//, '');
        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 6000);
            const response = await fetch(`${base}${path}`, { signal: controller.signal, cache: 'no-store' });
            clearTimeout(timeout);
            return `${label} ${host}: HTTP ${response.status}`;
        } catch {
            return `${label} ${host}: unreachable`;
        }
    }

    async function updateSourceStatus() {
        if (!sourceStatusEl) return;
        const modeLabels = {
            'chain-tidal-deezer': 'Chain TIDAL → Deezer',
            'chain-deezer-tidal': 'Chain Deezer → TIDAL',
            'tidal': 'TIDAL only',
            'deezer': 'Deezer only'
        };
        sourceStatusEl.textContent = 'Checking…';
        const earlyLabel = document.getElementById('sidebar-source-label');
        if (earlyLabel) earlyLabel.textContent = modeLabels[sourceSettings.getMode()];
        const [tidalStatus, deezerStatus] = await Promise.all([
            probeSource('TIDAL', sourceSettings.getTidalBase(), '/'),
            probeSource('Deezer', sourceSettings.getDeezerBase(), '/healthz')
        ]);
        sourceStatusEl.textContent = `${modeLabels[sourceSettings.getMode()]} · ${tidalStatus} · ${deezerStatus}`;
        const sidebarLabel = document.getElementById('sidebar-source-label');
        if (sidebarLabel) sidebarLabel.textContent = modeLabels[sourceSettings.getMode()];
    }

    async function onSourcesChanged() {
        // Stop old-source requests immediately before clearing their cache.
        ui.searchAbortController?.abort();
        player.preloadCache?.clear();
        await api.clearCache().catch(() => {});
        ui.renderApiSettings();
        updateSourceStatus();

        // Re-run the visible query/page using the newly selected source and
        // immediately re-resolve the current queue item for playback.
        const hash = window.location.hash;
        if (hash.startsWith('#search/')) {
            ui.renderSearchPage(decodeURIComponent(hash.slice('#search/'.length)));
        } else if (hash === '#home' || !hash) {
            ui.renderHomePage();
        }
        if (player.currentTrack) {
            player._forceSource = null;
            player.playTrackFromQueue();
        }
    }

    if (tidalManifestSetting) {
        tidalManifestSetting.value = sourceSettings.getTidalManifestType();
        tidalManifestSetting.addEventListener('change', (e) => {
            sourceSettings.setTidalManifestType(e.target.value);
            onSourcesChanged();
        });
    }

    if (sourceModeSetting) {
        sourceModeSetting.value = sourceSettings.getMode();
        sourceModeSetting.addEventListener('change', (e) => {
            sourceSettings.setMode(e.target.value);
            onSourcesChanged();
        });
    }
    if (tidalInstanceInput) {
        tidalInstanceInput.value = sourceSettings.getTidalBase();
        tidalInstanceInput.addEventListener('change', (e) => {
            sourceSettings.setTidalBase(e.target.value);
            e.target.value = sourceSettings.getTidalBase();
            onSourcesChanged();
        });
    }
    if (deezerInstanceInput) {
        deezerInstanceInput.value = sourceSettings.getDeezerBase();
        deezerInstanceInput.addEventListener('change', (e) => {
            sourceSettings.setDeezerBase(e.target.value);
            e.target.value = sourceSettings.getDeezerBase();
            onSourcesChanged();
        });
    }
    refreshSourcesBtn?.addEventListener('click', () => updateSourceStatus());
    updateSourceStatus();

    document.getElementById('clear-cache-btn')?.addEventListener('click', async () => {
        const btn = document.getElementById('clear-cache-btn');
        const originalText = btn.textContent;
        btn.textContent = 'Clearing...';
        btn.disabled = true;

        try {
            await api.clearCache();
            btn.textContent = 'Cleared!';
            setTimeout(() => {
                btn.textContent = originalText;
                btn.disabled = false;
                if (window.location.hash.includes('settings')) {
                    ui.renderApiSettings();
                }
            }, 1500);
        } catch (error) {
            console.error('Failed to clear cache:', error);
            btn.textContent = 'Error';
            setTimeout(() => {
                btn.textContent = originalText;
                btn.disabled = false;
            }, 1500);
        }
    });
}
