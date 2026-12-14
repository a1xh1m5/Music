//storage.js
// No instance is shipped by default: users point these at their own
// deployments (see Settings > Music Sources for deploy links).
const DEFAULT_TIDAL_INSTANCE = '';
const DEFAULT_DEEZER_INSTANCE = '';

// Source configuration: which backend(s) to use and where they live.
// - Tidal backend is a self-hosted binimum/hifi-api instance (default above,
//   overridable in Settings > Sources).
// - Deezer backend is a cfw-deezer-api worker; it must be configured by the
//   user in Settings (empty = disabled).
// - Mode decides priority: tidal only, deezer only, or a fallback chain.
export const sourceSettings = {
    MODE_KEY: 'yuke-source-mode',
    TIDAL_KEY: 'yuke-tidal-instance',
    DEEZER_KEY: 'yuke-deezer-instance',
    TIDAL_MANIFEST_KEY: 'yuke-tidal-manifest-type',
    MODES: ['chain-tidal-deezer', 'chain-deezer-tidal', 'tidal', 'deezer'],

    _get(key) {
        try { return localStorage.getItem(key); } catch { return null; }
    },
    _set(key, value) {
        try { localStorage.setItem(key, value); } catch {}
    },
    _normalize(url) {
        return (url || '').trim().replace(/\/+$/, '');
    },

    getMode() {
        const mode = this._get(this.MODE_KEY);
        return this.MODES.includes(mode) ? mode : 'chain-tidal-deezer';
    },
    setMode(mode) {
        if (this.MODES.includes(mode)) this._set(this.MODE_KEY, mode);
    },
    getTidalManifestType() {
        return this._get(this.TIDAL_MANIFEST_KEY) === 'HLS' ? 'HLS' : 'MPEG_DASH';
    },
    setTidalManifestType(type) {
        this._set(this.TIDAL_MANIFEST_KEY, type === 'HLS' ? 'HLS' : 'MPEG_DASH');
    },
    // Ordered source list for the current mode: ['tidal'], ['deezer'],
    // ['tidal','deezer'] or ['deezer','tidal'].
    getOrder() {
        switch (this.getMode()) {
            case 'tidal': return ['tidal'];
            case 'deezer': return ['deezer'];
            case 'chain-deezer-tidal': return ['deezer', 'tidal'];
            default: return ['tidal', 'deezer'];
        }
    },

    getTidalBase() {
        const stored = this._get(this.TIDAL_KEY);
        return this._normalize(stored !== null ? stored : DEFAULT_TIDAL_INSTANCE);
    },
    setTidalBase(url) {
        this._set(this.TIDAL_KEY, this._normalize(url));
    },

    getDeezerBase() {
        const stored = this._get(this.DEEZER_KEY);
        // unset -> the deployed worker; explicitly cleared -> disabled
        return this._normalize(stored !== null ? stored : DEFAULT_DEEZER_INSTANCE);
    },
    setDeezerBase(url) {
        this._set(this.DEEZER_KEY, this._normalize(url));
    },

    isDeezerEnabled() {
        return this.getDeezerBase().length > 0;
    }
};

export const apiSettings = {
    // v3: the old key held a stale hard-coded list of dead public instances
    STORAGE_KEY: 'yuke-api-instances-v3',
    INSTANCES_URL: "./instances.json",
    SPEED_TEST_CACHE_KEY: 'yuke-instance-speeds',
    SPEED_TEST_CACHE_DURATION: 1000 * 60 * 60,
    defaultInstances: [],
    instancesLoaded: false,

    async loadInstancesFromGitHub() {
        if (this.instancesLoaded) {
            return this.defaultInstances;
        }

        try {
            const response = await fetch(this.INSTANCES_URL);
            if (!response.ok) throw new Error('Failed to fetch instances');

            const data = await response.json();
            let allInstances = [];
            if (Array.isArray(data)) {
                allInstances = data;
            } else if (typeof data?.tidal === 'string') {
                allInstances = [data.tidal];
            } else if (Array.isArray(data?.tidal)) {
                allInstances = data.tidal;
            } else if (Array.isArray(data?.api)) {
                allInstances = data.api;
            } else if (data?.api && typeof data.api === 'object') {
                for (const config of Object.values(data.api)) {
                    if (Array.isArray(config?.urls)) allInstances.push(...config.urls);
                }
            }

            this.defaultInstances = allInstances.filter(Boolean);
            this.instancesLoaded = true;
            return this.defaultInstances;
        } catch (error) {
            console.error('Failed to load instances from GitHub:', error);
            this.defaultInstances = DEFAULT_TIDAL_INSTANCE ? [DEFAULT_TIDAL_INSTANCE] : [];
            this.instancesLoaded = true;
            return this.defaultInstances;
        }
    },

    async speedTestInstance(url) {
        const testUrl = url.endsWith('/')
            ? `${url}track/?id=204567804&quality=HIGH`
            : `${url}/track/?id=204567804&quality=HIGH`;

        const startTime = performance.now();

        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 5000);

            const response = await fetch(testUrl, {
                signal: controller.signal,
                cache: 'no-store'
            });

            clearTimeout(timeout);

            if (!response.ok) {
                return { url, speed: Infinity, error: `HTTP ${response.status}` };
            }

            const endTime = performance.now();
            const speed = endTime - startTime;

            return { url, speed, error: null };
        } catch (error) {
            return { url, speed: Infinity, error: error.message };
        }
    },

    async runSpeedTests(instances) {
        console.log('[SpeedTest] Testing', instances.length, 'instances...');

        const results = await Promise.all(
            instances.map(url => this.speedTestInstance(url))
        );

        const validResults = results.filter(r => r.speed !== Infinity);
        const failedResults = results.filter(r => r.speed === Infinity);

        if (failedResults.length > 0) {
            console.log('[SpeedTest] Failed instances:', failedResults.map(r => `${r.url} (${r.error})`));
        }

        validResults.sort((a, b) => a.speed - b.speed);

        console.log('[SpeedTest] Results:', validResults.map(r => `${r.url}: ${r.speed.toFixed(0)}ms`));

        const sortedInstances = [
            ...validResults.map(r => r.url),
            ...failedResults.map(r => r.url)
        ];

        const cacheData = {
            timestamp: Date.now(),
            speeds: results.reduce((acc, r) => {
                acc[r.url] = { speed: r.speed, error: r.error };
                return acc;
            }, {})
        };

        try {
            localStorage.setItem(this.SPEED_TEST_CACHE_KEY, JSON.stringify(cacheData));
        } catch (e) {
            console.warn('[SpeedTest] Failed to cache results');
        }

        return sortedInstances;
    },

    getCachedSpeedTests() {
        try {
            const cached = localStorage.getItem(this.SPEED_TEST_CACHE_KEY);
            if (!cached) return null;

            const data = JSON.parse(cached);

            if (Date.now() - data.timestamp > this.SPEED_TEST_CACHE_DURATION) {
                return null;
            }

            return data;
        } catch (e) {
            return null;
        }
    },

    sortInstancesByCache(instances, cachedData) {
        const speeds = cachedData.speeds;

        const sorted = [...instances].sort((a, b) => {
            const speedA = speeds[a]?.speed ?? Infinity;
            const speedB = speeds[b]?.speed ?? Infinity;
            return speedA - speedB;
        });

        console.log('[SpeedTest] Using cached results (age:',
            Math.round((Date.now() - cachedData.timestamp) / 1000 / 60), 'minutes)');

        return sorted;
    },

    async getInstances() {
        // The TIDAL backend is the single configured Hi-Fi instance
        // (Settings > Sources); instances.json only provides the default
        // when the user clears the field.
        const configured = sourceSettings.getTidalBase();
        if (configured) {
            return [configured];
        }
        return this.loadInstancesFromGitHub();
    },

    async refreshSpeedTests() {
        const instances = await this.getInstances();
        const sortedInstances = await this.runSpeedTests(instances);
        this.saveInstances(sortedInstances);
        return sortedInstances;
    },

    saveInstances(instances) {
        if (Array.isArray(instances) && instances[0]) {
            sourceSettings.setTidalBase(instances[0]);
        }
        try {
            localStorage.setItem(this.STORAGE_KEY, JSON.stringify(instances));
        } catch {}
    }
};

export const recentActivityManager = {
    STORAGE_KEY: 'monochrome-recent-activity',
    LIMIT: 10,

    _get() {
        try {
            const data = localStorage.getItem(this.STORAGE_KEY);
            const parsed = data ? JSON.parse(data) : { artists: [], albums: [], playlists: [] };
            if (!parsed.playlists) parsed.playlists = [];
            return parsed;
        } catch (e) {
            return { artists: [], albums: [], playlists: [] };
        }
    },

    _save(data) {
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(data));
    },

    getRecents() {
        return this._get();
    },

    _add(type, item) {
        const data = this._get();
        data[type] = data[type].filter(i => i.id !== item.id);
        data[type].unshift(item);
        data[type] = data[type].slice(0, this.LIMIT);
        this._save(data);
    },

    addArtist(artist) {
        this._add('artists', artist);
    },

    addAlbum(album) {
        this._add('albums', album);
    },

    addPlaylist(playlist) {
        this._add('playlists', playlist);
    }
};

export const themeManager = {
    // v2: reset stale 'system'/'dark' values saved by the old broken theme defaults
    STORAGE_KEY: 'monochrome-theme-v2',
    CUSTOM_THEME_KEY: 'monochrome-custom-theme',

    defaultThemes: {
        yuke: {},
        light: {},
        dark: {},
        monochrome: {},
        ocean: {},
        purple: {},
        forest: {}
    },

    getTheme() {
        try {
            const stored = localStorage.getItem(this.STORAGE_KEY);
            // migrate the pre-rename theme name
            return stored === 'comfort' ? 'yuke' : (stored || 'yuke');
        } catch (e) {
            return 'yuke';
        }
    },

    setTheme(theme) {
        localStorage.setItem(this.STORAGE_KEY, theme);

        // Drop any inline custom-theme variables so they cannot stick
        // around and override the theme the user just picked.
        const root = document.documentElement;
        const customKeys = this.getCustomTheme() ? Object.keys(this.getCustomTheme()) : [];
        const derivedKeys = ['card', 'card-foreground', 'input', 'ring', 'secondary-foreground', 'muted-foreground', 'primary-foreground'];
        for (const key of [...customKeys, ...derivedKeys]) {
            root.style.removeProperty(`--${key}`);
        }

        if (theme === 'system') {
            const isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
            root.setAttribute('data-theme', isDark ? 'dark' : 'light');
        } else if (theme === 'custom') {
            // data-theme="custom" scopes the yuke overrides OUT; the custom
            // colors themselves come from the inline variables applied here.
            root.setAttribute('data-theme', 'custom');
            const custom = this.getCustomTheme();
            if (custom) this.applyCustomTheme(custom);
        } else {
            root.setAttribute('data-theme', theme);
        }
    },

    getCustomTheme() {
        try {
            const stored = localStorage.getItem(this.CUSTOM_THEME_KEY);
            return stored ? JSON.parse(stored) : null;
        } catch (e) {
            return null;
        }
    },

    setCustomTheme(colors) {
        localStorage.setItem(this.CUSTOM_THEME_KEY, JSON.stringify(colors));
        localStorage.setItem(this.STORAGE_KEY, 'custom');
        document.documentElement.setAttribute('data-theme', 'custom');
        this.applyCustomTheme(colors);
    },

    applyCustomTheme(colors) {
        const root = document.documentElement;
        for (const [key, value] of Object.entries(colors)) {
            root.style.setProperty(`--${key}`, value);
        }
        // The custom palette has no card/input/ring entries, but components
        // (player bar, inputs, buttons) read those variables - derive them
        // from the palette so custom colors reach the whole UI.
        const derived = {
            'card': colors.secondary || colors.background,
            'card-foreground': colors.foreground,
            'input': colors.secondary || colors.background,
            'ring': colors.primary,
            'secondary-foreground': colors.foreground,
            'muted-foreground': colors.foreground,
            'primary-foreground': '#ffffff'
        };
        if (colors.primary && /^#[0-9a-f]{6}$/i.test(colors.primary)) {
            const n = parseInt(colors.primary.slice(1), 16);
            const lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
            derived['primary-foreground'] = lum > 0.6 ? '#111111' : '#ffffff';
        }
        for (const [key, value] of Object.entries(derived)) {
            if (value && !(key in colors)) {
                root.style.setProperty(`--${key}`, value);
            }
        }
    }
};

export const lastFMStorage = {
    STORAGE_KEY: 'lastfm-enabled',

    isEnabled() {
        try {
            return localStorage.getItem(this.STORAGE_KEY) === 'true';
        } catch (e) {
            return false;
        }
    },

    setEnabled(enabled) {
        localStorage.setItem(this.STORAGE_KEY, enabled ? 'true' : 'false');
    }
};

export const nowPlayingSettings = {
    STORAGE_KEY: 'now-playing-mode',

    getMode() {
        try {
            // Default: clicking the artwork opens the full-screen player
            return localStorage.getItem(this.STORAGE_KEY) || 'fullscreen';
        } catch (e) {
            return 'fullscreen';
        }
    },

    setMode(mode) {
        localStorage.setItem(this.STORAGE_KEY, mode);
    }
};

export const lyricsSettings = {
    DOWNLOAD_WITH_TRACKS: 'lyrics-download-with-tracks',

    shouldDownloadLyrics() {
        try {
            return localStorage.getItem(this.DOWNLOAD_WITH_TRACKS) === 'true';
        } catch (e) {
            return false;
        }
    },

    setDownloadLyrics(enabled) {
        localStorage.setItem(this.DOWNLOAD_WITH_TRACKS, enabled ? 'true' : 'false');
    }
};

export const backgroundSettings = {
    STORAGE_KEY: 'album-background-enabled',

    isEnabled() {
        try {
            // Default to true if not set
            return localStorage.getItem(this.STORAGE_KEY) !== 'false';
        } catch (e) {
            return true;
        }
    },

    setEnabled(enabled) {
        localStorage.setItem(this.STORAGE_KEY, enabled ? 'true' : 'false');
    }
};

export const trackListSettings = {
    STORAGE_KEY: 'track-list-actions-mode',

    getMode() {
        try {
            const mode = localStorage.getItem(this.STORAGE_KEY) || 'dropdown';
            document.documentElement.setAttribute('data-track-actions-mode', mode);
            return mode;
        } catch (e) {
            return 'dropdown';
        }
    },

    setMode(mode) {
        localStorage.setItem(this.STORAGE_KEY, mode);
        document.documentElement.setAttribute('data-track-actions-mode', mode);
    }
};

export const queueManager = {
    STORAGE_KEY: 'monochrome-queue',

    getQueue() {
        try {
            const data = localStorage.getItem(this.STORAGE_KEY);
            return data ? JSON.parse(data) : null;
        } catch (e) {
            return null;
        }
    },

    saveQueue(queueState) {
        try {
            // Only save essential data to avoid quota limits
            const minimalState = {
                queue: queueState.queue,
                shuffledQueue: queueState.shuffledQueue,
                originalQueueBeforeShuffle: queueState.originalQueueBeforeShuffle,
                currentQueueIndex: queueState.currentQueueIndex,
                shuffleActive: queueState.shuffleActive,
                repeatMode: queueState.repeatMode
            };
            localStorage.setItem(this.STORAGE_KEY, JSON.stringify(minimalState));
        } catch (e) {
            console.warn('Failed to save queue to localStorage:', e);
        }
    }
};



// System theme listener
if (typeof window !== 'undefined' && window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
        if (themeManager.getTheme() === 'system') {
            document.documentElement.setAttribute('data-theme', e.matches ? 'dark' : 'light');
        }
    });
}
