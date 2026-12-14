//js/visualizer.js
// Fullscreen-player background visualizer in the spirit of BetterLyrics'
// artwork visualizers - but ours: a domain-warped fbm aurora tinted by
// the artwork's accent color, rendered with WebGL2 (WebGL1 / 2D canvas
// fallbacks) and driven by the audio level when an analyser is
// available, procedurally otherwise. No external assets.

let sharedAudioGraph = null; // { ctx, analyser } once created for the <audio> element

function ensureAnalyser(audioEl) {
    if (sharedAudioGraph) return sharedAudioGraph.analyser;
    try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx || !audioEl) return null;
        const ctx = new Ctx();
        const source = ctx.createMediaElementSource(audioEl);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.82;
        source.connect(analyser);
        analyser.connect(ctx.destination);
        sharedAudioGraph = { ctx, analyser };
        return analyser;
    } catch {
        // MediaElementSource can only be created once; if another path
        // already claimed the element we simply run procedurally.
        return sharedAudioGraph?.analyser || null;
    }
}

function parseColor(value, fallback = [0.91, 0.51, 0.48]) {
    if (!value) return fallback;
    if (Array.isArray(value)) return value;
    const str = String(value).trim();
    const hex = str.match(/^#([0-9a-f]{6})$/i);
    if (hex) {
        const n = parseInt(hex[1], 16);
        return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }
    const rgb = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (rgb) return [+rgb[1] / 255, +rgb[2] / 255, +rgb[3] / 255];
    return fallback;
}

function derivePalette(accent) {
    const a = parseColor(accent);
    // complementary-ish second color: hue-rotated channels
    const b = [a[2], a[0], a[1]].map(v => 0.25 + v * 0.7);
    const deep = a.map(v => v * 0.32);
    return { a, b, deep };
}

const VERT = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
    v_uv = a_pos * 0.5 + 0.5;
    gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform float u_time;
uniform vec2 u_res;
uniform float u_amp;
uniform vec3 u_colorA;
uniform vec3 u_colorB;
uniform vec3 u_colorDeep;

float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
        mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
        mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
        u.y
    );
}

float fbm(vec2 p) {
    float value = 0.0;
    float amplitude = 0.5;
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    for (int i = 0; i < 5; i++) {
        value += amplitude * noise(p);
        p = rot * p * 2.0 + vec2(3.1, 1.7);
        amplitude *= 0.55;
    }
    return value;
}

void main() {
    vec2 uv = v_uv;
    float aspect = u_res.x / max(u_res.y, 1.0);
    vec2 p = uv * vec2(aspect, 1.0) * 2.4;

    float t = u_time * 0.08;
    vec2 warp = vec2(
        fbm(p + vec2(t, t * 0.7)),
        fbm(p + vec2(5.2 + t * 0.5, 1.3 - t * 0.4))
    );
    float n = fbm(p + (warp - 0.5) * (1.6 + u_amp * 1.7));

    vec3 col = mix(u_colorDeep, u_colorA, smoothstep(0.25, 0.85, n));
    col = mix(col, u_colorB, smoothstep(0.45, 0.95, fbm(p - warp * 0.8 + vec2(t * 0.6, 0.0))) * 0.75);

    // soft glow that breathes with the level
    float glow = smoothstep(0.9, 0.0, length(uv - vec2(0.32, 0.45)));
    col += u_colorA * glow * (0.10 + u_amp * 0.28);

    // gentle vignette
    float vig = smoothstep(1.25, 0.45, length(uv - 0.5) * 1.6);
    col *= mix(0.72, 1.0, vig);

    outColor = vec4(col, 1.0);
}`;

const VERT1 = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
    v_uv = a_pos * 0.5 + 0.5;
    gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAG1 = FRAG
    .replace('#version 300 es', '')
    .replace('precision highp float;', 'precision highp float;')
    .replace('in vec2 v_uv;', 'varying vec2 v_uv;')
    .replace('out vec4 outColor;', '')
    .replace(/outColor = vec4\(col, 1.0\);/, 'gl_FragColor = vec4(col, 1.0);')
    .replace(/layout\(location = 0\) in /, 'in ');

function compileShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
    }
    return shader;
}

function linkProgram(gl, vertSrc, fragSrc) {
    const program = gl.createProgram();
    gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, vertSrc));
    gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, fragSrc));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    return program;
}

class Visualizer {
    constructor(canvas, audioEl) {
        this.canvas = canvas;
        this.audio = audioEl;
        this.raf = null;
        this.startedAt = performance.now();
        this.level = 0;
        this.gl = canvas.getContext('webgl2', { antialias: false, alpha: false })
            || canvas.getContext('webgl', { antialias: false, alpha: false });
        this.isWebGL2 = !!this.gl?.getParameter?.(this.gl.VERSION)?.includes?.('WebGL 2') || !!canvas.getContext('webgl2', { antialias: false });
        this.mode = this.gl ? 'gl' : '2d';
        this.ctx2d = this.gl ? null : canvas.getContext('2d');
        this.analyser = null;
        this.freqData = null;
        this.palette = derivePalette(null);
        this._resize = this._resize.bind(this);
        this._frame = this._frame.bind(this);
        if (this.gl) this._setupGl();
    }

    _setupGl() {
        const gl = this.gl;
        const is2 = this.isWebGL2;
        // Re-fetch a webgl2 context explicitly if the first probe missed it
        this.program = linkProgram(gl, is2 ? VERT : VERT1, is2 ? FRAG : FRAG1);
        if (!this.program) {
            // one retry: plain WebGL1 shaders on a webgl context
            const gl1 = this.canvas.getContext('webgl', { antialias: false, alpha: false });
            if (gl1 && gl1 !== gl) {
                this.gl = gl1;
                this.program = linkProgram(gl1, VERT1, FRAG1);
            }
        }
        if (!this.program) {
            this.mode = '2d';
            this.ctx2d = this.canvas.getContext('2d');
            this.gl = null;
            return;
        }
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        const loc = gl.getAttribLocation(this.program, 'a_pos');
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        this.uniforms = {
            time: gl.getUniformLocation(this.program, 'u_time'),
            res: gl.getUniformLocation(this.program, 'u_res'),
            amp: gl.getUniformLocation(this.program, 'u_amp'),
            colorA: gl.getUniformLocation(this.program, 'u_colorA'),
            colorB: gl.getUniformLocation(this.program, 'u_colorB'),
            colorDeep: gl.getUniformLocation(this.program, 'u_colorDeep')
        };
    }

    setAccent(accent) {
        this.palette = derivePalette(accent);
    }

    _resize() {
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        const rect = this.canvas.getBoundingClientRect();
        const w = Math.max(2, Math.round(rect.width * dpr));
        const h = Math.max(2, Math.round(rect.height * dpr));
        if (this.canvas.width !== w || this.canvas.height !== h) {
            this.canvas.width = w;
            this.canvas.height = h;
        }
    }

    _level() {
        if (this.analyser && this.freqData) {
            this.analyser.getByteFrequencyData(this.freqData);
            let sum = 0;
            const n = Math.floor(this.freqData.length * 0.7);
            for (let i = 0; i < n; i++) sum += this.freqData[i];
            const avg = n ? sum / n / 255 : 0;
            if (avg > 0.01) return Math.min(1, avg * 1.6);
        }
        const t = (performance.now() - this.startedAt) / 1000;
        return 0.35 + 0.22 * Math.sin(t * 2.1) + 0.13 * Math.sin(t * 5.3 + 1.7);
    }

    _frame() {
        this._resize();
        const t = (performance.now() - this.startedAt) / 1000;
        const target = this._level();
        this.level += (target - this.level) * 0.12;

        if (this.mode === 'gl' && this.gl && this.program) {
            const gl = this.gl;
            gl.viewport(0, 0, this.canvas.width, this.canvas.height);
            gl.useProgram(this.program);
            gl.uniform1f(this.uniforms.time, t);
            gl.uniform2f(this.uniforms.res, this.canvas.width, this.canvas.height);
            gl.uniform1f(this.uniforms.amp, this.level);
            gl.uniform3fv(this.uniforms.colorA, this.palette.a);
            gl.uniform3fv(this.uniforms.colorB, this.palette.b);
            gl.uniform3fv(this.uniforms.colorDeep, this.palette.deep);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        } else if (this.ctx2d) {
            const ctx = this.ctx2d;
            const w = this.canvas.width, h = this.canvas.height;
            const [ar, ag, ab] = this.palette.a.map(v => Math.round(v * 255));
            const [br, bg, bb] = this.palette.b.map(v => Math.round(v * 255));
            const [dr, dg, db] = this.palette.deep.map(v => Math.round(v * 255));
            ctx.fillStyle = `rgb(${dr},${dg},${db})`;
            ctx.fillRect(0, 0, w, h);
            ctx.globalCompositeOperation = 'lighter';
            for (let i = 0; i < 3; i++) {
                const x = w * (0.5 + 0.38 * Math.sin(t * 0.23 + i * 2.1));
                const y = h * (0.5 + 0.34 * Math.cos(t * 0.19 + i * 1.7));
                const radius = Math.max(w, h) * (0.45 + this.level * 0.12);
                const grad = ctx.createRadialGradient(x, y, 0, x, y, radius);
                const [cr, cg, cb] = i % 2 ? [br, bg, bb] : [ar, ag, ab];
                grad.addColorStop(0, `rgba(${cr},${cg},${cb},0.55)`);
                grad.addColorStop(1, 'rgba(0,0,0,0)');
                ctx.fillStyle = grad;
                ctx.fillRect(0, 0, w, h);
            }
            ctx.globalCompositeOperation = 'source-over';
        }

        this.raf = requestAnimationFrame(this._frame);
    }

    start(accent) {
        this.setAccent(accent);
        try {
            this.analyser = ensureAnalyser(this.audio);
            if (this.analyser) {
                this.analyser.resume?.();
                this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
            }
        } catch {}
        window.addEventListener('resize', this._resize);
        this._resize();
        if (this.raf === null) this.raf = requestAnimationFrame(this._frame);
    }

    stop() {
        if (this.raf !== null) {
            cancelAnimationFrame(this.raf);
            this.raf = null;
        }
        window.removeEventListener('resize', this._resize);
    }
}

let activeVisualizer = null;

export function startVisualizer(canvas, audioEl, accent) {
    if (!canvas || !audioEl) return null;
    if (!activeVisualizer || activeVisualizer.canvas !== canvas) {
        activeVisualizer?.stop();
        activeVisualizer = new Visualizer(canvas, audioEl);
    }
    activeVisualizer.start(accent);
    return activeVisualizer;
}

export function stopVisualizer() {
    activeVisualizer?.stop();
}
