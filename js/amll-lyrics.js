//js/amll-lyrics.js
// AMLL (Apple Music-like Lyrics) integration: lazily loads
// @applemusic-like-lyrics/core from CDN (the package ships no CDN build,
// so we import its ESM bundle via jsDelivr) and drives LyricPlayer from
// the <audio> element, exactly like the AMLL vanilla quick-start.
// https://github.com/amll-dev/applemusic-like-lyrics

const CORE_URL = 'https://cdn.jsdelivr.net/npm/@applemusic-like-lyrics/core@0.7.2/+esm';
const CORE_CSS_URL = 'https://cdn.jsdelivr.net/npm/@applemusic-like-lyrics/core@0.7.2/dist/style.css';

let coreModulePromise = null;

function loadCore() {
    if (!coreModulePromise) {
        coreModulePromise = (async () => {
            if (!document.getElementById('amll-core-css')) {
                const link = document.createElement('link');
                link.id = 'amll-core-css';
                link.rel = 'stylesheet';
                link.href = CORE_CSS_URL;
                document.head.appendChild(link);
            }
            return import(/* @vite-ignore */ CORE_URL);
        })().catch(error => {
            coreModulePromise = null;
            throw error;
        });
    }
    return coreModulePromise;
}

function parseTimeToMs(value) {
    if (!value) return null;
    const str = String(value).trim();
    // HH:MM:SS.mmm | MM:SS.mmm | SS.mmm
    const parts = str.split(':');
    if (parts.length === 3) {
        return Math.round(((+parts[0]) * 3600 + (+parts[1]) * 60 + parseFloat(parts[2])) * 1000);
    }
    if (parts.length === 2) {
        return Math.round(((+parts[0]) * 60 + parseFloat(parts[1])) * 1000);
    }
    const num = parseFloat(str);
    return isNaN(num) ? null : Math.round(num * 1000);
}

// Parse TTML (as served by lrc.red) into AMLL LyricLine[]:
// { startTime, endTime, words: [{ startTime, endTime, word }] } in ms.
export function parseTtmlToLyricLines(ttmlText) {
    const doc = new DOMParser().parseFromString(ttmlText, 'text/xml');
    const paragraphs = doc.querySelectorAll('p');
    const lines = [];

    paragraphs.forEach((p, index) => {
        const lineStart = parseTimeToMs(p.getAttribute('begin'));
        const lineEnd = parseTimeToMs(p.getAttribute('end'));
        const words = [];

        const collectWords = (node) => {
            node.childNodes.forEach(child => {
                if (child.nodeType === Node.ELEMENT_NODE && child.tagName.toLowerCase() === 'span' && child.getAttribute('begin')) {
                    words.push({
                        startTime: parseTimeToMs(child.getAttribute('begin')) ?? lineStart ?? 0,
                        endTime: parseTimeToMs(child.getAttribute('end')) ?? lineStart ?? 0,
                        word: child.textContent || ''
                    });
                } else if (child.nodeType === Node.ELEMENT_NODE) {
                    collectWords(child);
                }
            });
        };
        collectWords(p);

        if (!words.length) {
            const text = (p.textContent || '').trim();
            if (!text) return;
            words.push({
                startTime: lineStart ?? index * 4000,
                endTime: lineEnd ?? (lineStart ?? index * 4000) + 4000,
                word: text
            });
        }

        const startTime = lineStart ?? words[0].startTime;
        const endTime = lineEnd ?? words[words.length - 1].endTime;
        lines.push({ startTime, endTime, words });
    });

    return lines.filter(line => line.words.length && String(line.words.map(w => w.word).join('')).trim());
}

// Parse classic LRC ([mm:ss.xx]text) into whole-line AMLL lines.
export function lrcToLyricLines(lrcText) {
    if (!lrcText) return [];
    const lines = [];
    for (const rawLine of String(lrcText).split('\n')) {
        const match = rawLine.match(/\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)/);
        if (!match) continue;
        const startTime = Math.round(((+match[1]) * 60 + parseFloat(match[2])) * 1000);
        lines.push({
            startTime,
            endTime: startTime + 4000,
            words: [{ startTime, endTime: startTime + 4000, word: match[3] }]
        });
    }
    lines.sort((a, b) => a.startTime - b.startTime);
    for (let i = 0; i < lines.length; i++) {
        const next = lines[i + 1];
        lines[i].endTime = next ? next.startTime : lines[i].startTime + 5000;
        lines[i].words[0].endTime = lines[i].endTime;
    }
    return lines;
}

function formatLrcTime(ms) {
    const totalSeconds = Math.max(0, ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds - minutes * 60;
    return `[${String(minutes).padStart(2, '0')}:${seconds.toFixed(2).padStart(5, '0')}]`;
}

export function lyricLinesToLrc(lines) {
    if (!lines?.length) return '';
    return lines
        .map(line => `${formatLrcTime(line.startTime)}${line.words.map(w => w.word).join('')}`)
        .join('\n');
}

export function lyricLinesToPlainText(lines) {
    return (lines || []).map(line => line.words.map(w => w.word).join('')).join('\n');
}

// A mounted AMLL LyricPlayer synced to an <audio> element.
export class AmllLyricsView {
    constructor(coreModule, host, audio) {
        this.host = host;
        this.audio = audio;
        const Ctor = coreModule.LyricPlayer || coreModule.DomLyricPlayer;
        if (!Ctor) throw new Error('AMLL LyricPlayer not found in core module');
        this.player = new Ctor();
        this.element = this.player.getElement();
        this.element.classList?.add?.('amll-lyric-player');
        host.innerHTML = '';
        host.appendChild(this.element);
        this._raf = null;
        this._lastFrame = -1;
        this._onPlay = () => this.player.resume?.();
        this._onPause = () => this.player.pause?.();
        this._onSeeked = () => this.player.setCurrentTime?.(Math.round(this.audio.currentTime * 1000), true);
        audio.addEventListener('play', this._onPlay);
        audio.addEventListener('pause', this._onPause);
        audio.addEventListener('seeked', this._onSeeked);
        this._tick = this._tick.bind(this);
        this.lines = [];
        // Click a lyric line to seek to it. AMLL virtualizes wrappers, so
        // DOM order does not map to lyric index - match by line text
        // (choosing the candidate closest to the current position).
        this._onHostClick = (e) => {
            const wrapper = e.target.closest?.('[data-amll-role="line-wrapper"]');
            if (!wrapper || !this.lines.length) return;
            const normalize = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
            const clickedText = normalize(wrapper.innerText || wrapper.textContent);
            if (!clickedText) return;
            const nowMs = this.audio.currentTime * 1000;
            let best = null;
            for (const line of this.lines) {
                const lineText = normalize(line.words.map(w => w.word).join(''));
                if (lineText && (lineText === clickedText || clickedText.startsWith(lineText) || lineText.startsWith(clickedText))) {
                    if (!best || Math.abs(line.startTime - nowMs) < Math.abs(best.startTime - nowMs)) best = line;
                }
            }
            if (best && isFinite(best.startTime)) {
                this.audio.currentTime = Math.max(0, best.startTime / 1000);
                this.audio.play?.().catch(() => {});
            }
        };
        host.addEventListener('click', this._onHostClick);
    }

    setLines(lines) {
        this.lines = lines || [];
        if (typeof this.player.setLyricLines === 'function') {
            this.player.setLyricLines(lines || [], Math.round(this.audio.currentTime * 1000));
        }
    }

    start() {
        if (this._raf === null) {
            this._lastFrame = -1;
            this._raf = requestAnimationFrame(this._tick);
        }
    }

    stop() {
        if (this._raf !== null) {
            cancelAnimationFrame(this._raf);
            this._raf = null;
        }
    }

    _tick(frameTime) {
        const delta = this._lastFrame === -1 ? 0 : frameTime - this._lastFrame;
        this._lastFrame = frameTime;
        // Only drive the (Pixi-backed) renderer while actually visible
        if (this.host.isConnected && this.host.offsetParent !== null) {
            if (!this.audio.paused) {
                this.player.setCurrentTime?.(Math.round(this.audio.currentTime * 1000));
            }
            this.player.update?.(delta);
        }
        this._raf = requestAnimationFrame(this._tick);
    }

    destroy() {
        this.stop();
        this.audio.removeEventListener('play', this._onPlay);
        this.audio.removeEventListener('pause', this._onPause);
        this.audio.removeEventListener('seeked', this._onSeeked);
        this.host.removeEventListener('click', this._onHostClick);
        try { this.player.destroy?.(); } catch {}
        this.element.remove();
    }
}

const viewsByHost = new WeakMap();

export async function getOrCreateAmllView(host, audio) {
    if (!host || !audio) return null;
    const existing = viewsByHost.get(host);
    if (existing) return existing;
    const core = await loadCore();
    const view = new AmllLyricsView(core, host, audio);
    viewsByHost.set(host, view);
    return view;
}
