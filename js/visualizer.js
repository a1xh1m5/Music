//js/visualizer.js
// Official Kawarp renderer (@kawarp/core): WebGL fluid album-art motion
// using Kawase blur + domain warping. It renders artwork, not audio
// waveforms; this is the same style of artwork-driven visualizer used by
// native music clients.
const KAWARP_URL = 'https://cdn.jsdelivr.net/npm/@kawarp/core@1.4.0/+esm';
let modulePromise = null;
let instance = null;
let currentCanvas = null;
let currentSource = null;
let generation = 0;
let resizeListener = null;

function loadModule() {
    if (!modulePromise) {
        modulePromise = import(/* @vite-ignore */ KAWARP_URL).catch(error => {
            modulePromise = null;
            throw error;
        });
    }
    return modulePromise;
}

function sourceKey(source) {
    return typeof source === 'string' ? source : source?.currentSrc || source?.src || source;
}

function sizeCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.max(2, Math.round(rect.width * dpr));
    canvas.height = Math.max(2, Math.round(rect.height * dpr));
}

async function loadStillImage(source) {
    const url = String(source);
    const isTidalImage = (() => {
        try { return new URL(url).hostname === 'resources.tidal.com'; }
        catch { return false; }
    })();
    const proxyUrl = `https://wsrv.nl/?url=${encodeURIComponent(url)}`;
    // TIDAL image responses omit ACAO, so don't trigger a guaranteed CORS
    // console error by trying them directly first. Other CDNs get a direct
    // attempt, then the same public-artwork-only proxy fallback.
    if (isTidalImage) {
        try { await instance.loadImage(proxyUrl); return; } catch {}
    }
    try {
        await instance.loadImage(url);
    } catch (directError) {
        if (isTidalImage) throw directError;
        await instance.loadImage(proxyUrl);
    }
}

export async function startVisualizer(canvas, artworkSource) {
    if (!canvas || !artworkSource) return null;
    const requestId = ++generation;
    try {
        const module = await loadModule();
        if (requestId !== generation) return null;
        const Kawarp = module.Kawarp || module.default?.Kawarp || module.default;
        if (typeof Kawarp !== 'function') throw new Error('Kawarp constructor missing');

        if (!instance || currentCanvas !== canvas) {
            if (instance) {
                try { instance.dispose(); } catch {}
            }
            instance = null;
            currentSource = null;
            currentCanvas = canvas;
            sizeCanvas(canvas);
            instance = new Kawarp(canvas, {
                warpIntensity: 0.78,
                blurPasses: 8,
                animationSpeed: 0.72,
                transitionDuration: 850,
                saturation: 1.3,
                tintColor: [0.08, 0.07, 0.13],
                tintIntensity: 0.28,
                dithering: 0.006,
                scale: 1.05
            });
            resizeListener = () => {
                if (!canvas.isConnected || !instance) return;
                sizeCanvas(canvas);
                instance.resize();
            };
            window.addEventListener('resize', resizeListener);
        }
        await loadSource(artworkSource, requestId);
        if (requestId !== generation) return null;
        instance.start();
        return instance;
    } catch (error) {
        // Static CSS artwork blur remains visible as a graceful fallback
        console.debug('Kawarp artwork visualizer unavailable:', error);
        return null;
    }
}

async function loadSource(source, requestId = generation) {
    if (!instance || !source) return;
    const key = sourceKey(source);
    if (key === currentSource) return;
    if (source instanceof HTMLVideoElement) {
        instance.loadVideo(source, {
            sampleWidth: 112,
            sampleHeight: 64,
            downsampleFactor: 2,
            smoothing: 140,
            frameRate: 24,
            onError: () => {
                // Cross-origin videos may render in <video> but be blocked
                // from WebGL texture upload; fall back to the public poster.
                try { instance?.unloadVideo(); } catch {}
                if (source.poster) loadStillImage(source.poster).catch(() => {});
            }
        });
    } else {
        await loadStillImage(source);
    }
    if (requestId !== generation) return;
    currentSource = key;
}

export async function updateVisualizerSource(source) {
    try {
        await loadSource(source, generation);
        instance?.start();
    } catch (error) {
        console.debug('Kawarp source update failed:', error);
    }
}

export function stopVisualizer({ dispose = false } = {}) {
    generation++;
    if (!instance) return;
    if (dispose) {
        try { instance.dispose(); } catch {}
        if (resizeListener) window.removeEventListener('resize', resizeListener);
        resizeListener = null;
        instance = null;
        currentCanvas = null;
        currentSource = null;
    } else {
        try { instance.stop(); } catch {}
    }
}
