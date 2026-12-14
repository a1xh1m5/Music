//js/side-panel.js
// Right-hand side panel shared by Queue and Lyrics (AMLL).
// Opened via the queue button, lyrics button, 'q'/'l' shortcuts and
// window events ('yuke:open-side-panel' / 'yuke:close-side-panel').
import { getOrCreateAmllView } from './amll-lyrics.js';
import { getTrackTitle, getTrackArtists } from './utils.js';

export function initSidePanel({ player, api, lyricsManager, audioPlayer }) {
    const panel = document.getElementById('side-panel');
    const scrim = document.getElementById('side-panel-scrim');
    const lyricsHost = document.getElementById('side-lyrics-host');
    const lyricsStatus = document.getElementById('side-lyrics-status');
    const downloadBtn = document.getElementById('side-download-lrc-btn');
    if (!panel) return { open() {}, close() {}, refreshLyrics() {}, isOpen: () => false };

    let currentTab = 'queue';
    let lyricsView = null;
    let lyricsForTrackId = null;

    const setTab = (tab) => {
        currentTab = tab;
        document.querySelectorAll('.side-tab').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.sideTab === tab);
        });
        document.querySelectorAll('.side-tab-content').forEach(section => {
            section.classList.toggle('active', section.id === `side-tab-${tab}`);
        });
        if (tab === 'queue') {
            window.renderQueueFunction?.();
        } else {
            lyricsView?.start();
            refreshLyrics(player.currentTrack);
        }
    };

    const isOpen = () => panel.classList.contains('open');

    const open = (tab = 'queue') => {
        panel.classList.add('open');
        panel.setAttribute('aria-hidden', 'false');
        document.body.classList.add('side-panel-open');
        scrim?.classList.add('visible');
        setTab(tab);
        if (tab === 'lyrics') refreshLyrics(player.currentTrack);
    };

    const close = () => {
        panel.classList.remove('open');
        panel.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('side-panel-open');
        scrim?.classList.remove('visible');
    };

    panel.querySelectorAll('.side-tab').forEach(btn => {
        btn.addEventListener('click', () => setTab(btn.dataset.sideTab));
    });
    document.getElementById('close-side-panel-btn')?.addEventListener('click', close);
    scrim?.addEventListener('click', close);
    downloadBtn?.addEventListener('click', () => {
        if (lyricsManager.currentLyrics && player.currentTrack) {
            lyricsManager.downloadLRC(lyricsManager.currentLyrics, player.currentTrack);
        }
    });

    window.addEventListener('yuke:open-side-panel', (e) => {
        const tab = e.detail?.tab || 'queue';
        if (e.detail?.toggle && isOpen() && currentTab === tab) close();
        else open(tab);
    });
    window.addEventListener('yuke:close-side-panel', close);

    async function refreshLyrics(track) {
        if (!track) {
            if (lyricsStatus) lyricsStatus.textContent = 'Select a song to see its lyrics.';
            if (lyricsHost) lyricsHost.innerHTML = '';
            lyricsForTrackId = null;
            return;
        }
        if (lyricsForTrackId === String(track.id) && lyricsManager.currentLyrics) {
            // Already fetched (e.g. in fullscreen): just (re)mount it here
            const data = lyricsManager.currentLyrics;
            if (data.lines?.length) {
                try {
                    lyricsView = await getOrCreateAmllView(lyricsHost, audioPlayer);
                    lyricsView.setLines(data.lines);
                    lyricsView.start();
                } catch {}
            }
            return;
        }
        lyricsForTrackId = String(track.id);
        if (lyricsStatus) lyricsStatus.textContent = 'Loading lyrics…';
        try {
            const data = await lyricsManager.fetchLyrics(track);
            if (String(track.id) !== lyricsForTrackId) return; // track changed meanwhile
            if (!data || (!data.lines?.length && !data.lyrics)) {
                if (lyricsStatus) lyricsStatus.textContent = 'No lyrics available for this track.';
                if (lyricsHost) lyricsHost.innerHTML = '';
                lyricsManager.currentLyrics = null;
                return;
            }
            lyricsManager.currentLyrics = data;
            if (lyricsStatus) {
                lyricsStatus.textContent = `${getTrackTitle(track)} — ${getTrackArtists(track)} · via ${data.lyricsProvider || data.source || 'lyrics'}`;
            }
            if (data.lines?.length) {
                try {
                    lyricsView = await getOrCreateAmllView(lyricsHost, audioPlayer);
                    lyricsView.setLines(data.lines);
                    lyricsView.start();
                } catch (error) {
                    console.debug('AMLL view unavailable, plain lyrics fallback:', error);
                    lyricsHost.innerHTML = `<div class="side-lyrics-plain">${(data.lyrics || '').split('\n').map(l => `<p>${l || '&nbsp;'}</p>`).join('')}</div>`;
                }
            } else if (data.lyrics) {
                lyricsHost.innerHTML = `<div class="side-lyrics-plain">${data.lyrics.split('\n').map(l => `<p>${l || '&nbsp;'}</p>`).join('')}</div>`;
            }
            if (downloadBtn) downloadBtn.disabled = !lyricsManager.generateLRCContent(data, track);
        } catch (error) {
            if (lyricsStatus) lyricsStatus.textContent = 'Failed to load lyrics.';
        }
    }

    const toggleLyrics = () => {
        if (isOpen() && currentTab === 'lyrics') close();
        else open('lyrics');
    };

    return { open, close, setTab, refreshLyrics, isOpen, getTab: () => currentTab, toggleLyrics };
}
