// WebGL2Renderer.ts — Fallback cuando no hay WebGPU. Misma salida que layer.wgsl:
// textura RGBA8 sin premultiplicar -> salida premultiplicada con opacidad, ajustada ("contain") al canvas.

import type { RendererBackend, RendererFailureAware } from '../RendererBackend';

const VS = `#version 300 es
uniform vec2 uScale;
out vec2 vUv;
void main() {
    // Quad de 2 triángulos generado en el shader (sin vertex buffer).
    vec2 p[6] = vec2[6](vec2(-1,-1), vec2(1,-1), vec2(-1,1), vec2(-1,1), vec2(1,-1), vec2(1,1));
    vec2 xy = p[gl_VertexID];
    gl_Position = vec4(xy * uScale, 0.0, 1.0);
    vUv = vec2(xy.x * 0.5 + 0.5, 0.5 - xy.y * 0.5);   // Y invertida: origen arriba-izquierda
}`;

const FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform float uOpacity;
in vec2 vUv;
out vec4 outColor;
void main() {
    vec4 c = texture(uTex, vUv);
    float a = c.a * uOpacity;
    outColor = vec4(c.rgb * a, a);                     // premultiplicado
}`;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const message = gl.getShaderInfoLog(sh) ?? 'Error de shader';
        gl.deleteShader(sh);
        throw new Error(message);
    }
    return sh;
}

function flipRows(source: Uint8Array, width: number, height: number): Uint8Array {
    const rowBytes = width * 4;
    const output = new Uint8Array(source.length);
    for (let row = 0; row < height; row++) {
        const sourceStart = (height - row - 1) * rowBytes;
        output.set(source.subarray(sourceStart, sourceStart + rowBytes), row * rowBytes);
    }
    return output;
}

export class WebGL2Renderer implements RendererBackend, RendererFailureAware {
    readonly kind = 'webgl2' as const;
    private tex: WebGLTexture | null = null;
    private texW = 0;
    private texH = 0;
    private opacity = 1;
    private failureHandler: ((error: unknown) => void) | null = null;
    private destroyed = false;
    private contextLost = false;

    private readonly handleContextLost = (event: Event): void => {
        event.preventDefault();
        if (this.destroyed) return;
        this.contextLost = true;
        this.failureHandler?.(new Error('Se perdio el contexto grafico de WebGL2.'));
    };

    private constructor(
        private readonly canvas: HTMLCanvasElement,
        private readonly gl: WebGL2RenderingContext,
        private readonly prog: WebGLProgram,
        private readonly uScale: WebGLUniformLocation | null,
        private readonly uOpacity: WebGLUniformLocation | null,
    ) {
        this.canvas.addEventListener('webglcontextlost', this.handleContextLost, false);
    }

    static create(canvas: HTMLCanvasElement): WebGL2Renderer {
        const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: false, preserveDrawingBuffer: true });
        if (!gl) throw new Error('WebGL2 no disponible');

        const prog = gl.createProgram();
        if (!prog) {
            gl.getExtension('WEBGL_lose_context')?.loseContext();
            throw new Error('No se pudo crear el programa WebGL2.');
        }
        try {
            gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
            gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
            gl.linkProgram(prog);
            if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
                throw new Error(gl.getProgramInfoLog(prog) ?? 'Error de enlace');
            }

            gl.useProgram(prog);
            gl.uniform1i(gl.getUniformLocation(prog, 'uTex'), 0);
            const renderer = new WebGL2Renderer(canvas, gl, prog,
                gl.getUniformLocation(prog, 'uScale'), gl.getUniformLocation(prog, 'uOpacity'));
            for (const shader of gl.getAttachedShaders(prog) ?? []) {
                gl.detachShader(prog, shader);
                gl.deleteShader(shader);
            }
            return renderer;
        } catch (error) {
            for (const shader of gl.getAttachedShaders(prog) ?? []) {
                gl.detachShader(prog, shader);
                gl.deleteShader(shader);
            }
            gl.deleteProgram(prog);
            gl.getExtension('WEBGL_lose_context')?.loseContext();
            throw error;
        }
    }

    setFailureHandler(handler: (error: unknown) => void): void {
        this.failureHandler = handler;
        if (!this.contextLost && this.gl.isContextLost()) this.contextLost = true;
        if (!this.contextLost) return;
        void Promise.resolve().then(() => {
            if (this.destroyed || this.failureHandler !== handler) return;
            handler(new Error('Se perdio el contexto grafico de WebGL2.'));
        });
    }

    ensureSize(width: number, height: number): void {
        const gl = this.gl;
        if (this.tex && width === this.texW && height === this.texH) return;
        if (this.tex) gl.deleteTexture(this.tex);
        this.tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.tex);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);   // ver píxeles reales al ampliar
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        this.texW = width;
        this.texH = height;
    }

    writeRegion(x: number, y: number, w: number, h: number, pixels: Uint8Array, bytesPerRow: number): void {
        const gl = this.gl;
        if (!this.tex) return;
        gl.bindTexture(gl.TEXTURE_2D, this.tex);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, bytesPerRow / 4);   // stride del tile, no del recorte
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    }

    setOpacity(value: number): void { this.opacity = Math.min(1, Math.max(0, value)); }

    async capturePixels(): Promise<{ width: number; height: number; pixels: Uint8Array }> {
        if (!this.tex || this.texW <= 0 || this.texH <= 0) throw new Error('La textura WebGL2 todavía no está disponible.');
        const gl = this.gl;
        const framebuffer = gl.createFramebuffer();
        if (!framebuffer) throw new Error('No se pudo crear el framebuffer de captura.');
        const previous = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            restoreCaptureFramebuffer(gl, previous, framebuffer);
            throw new Error('La textura WebGL2 no está lista para lectura.');
        }
        try {
            const raw = new Uint8Array(this.texW * this.texH * 4);
            gl.readPixels(0, 0, this.texW, this.texH, gl.RGBA, gl.UNSIGNED_BYTE, raw);
            return { width: this.texW, height: this.texH, pixels: flipRows(raw, this.texW, this.texH) };
        } finally {
            restoreCaptureFramebuffer(gl, previous, framebuffer);
        }
    }

    render(): void {
        if (!this.tex) return;
        const size = this.resizeCanvasToDisplaySize();
        const scale = this.calculateContainScale(size.width, size.height);
        this.gl.viewport(0, 0, size.width, size.height);
        this.configureCanvasBlending();
        this.drawTexturedQuad(scale.x, scale.y);
    }

    private resizeCanvasToDisplaySize(): { width: number; height: number } {
        const dpr = window.devicePixelRatio || 1;
        const renderScale = Math.min(4, Math.max(1, Number(this.canvas.dataset.renderScale) || 1));
        const width = Math.max(1, Math.floor(this.canvas.clientWidth * dpr * renderScale));
        const height = Math.max(1, Math.floor(this.canvas.clientHeight * dpr * renderScale));
        if (this.canvas.width !== width || this.canvas.height !== height) {
            this.canvas.width = width;
            this.canvas.height = height;
        }
        return { width, height };
    }

    private calculateContainScale(width: number, height: number): { x: number; y: number } {
        const imageAspect = this.texW / this.texH;
        const canvasAspect = width / height;
        return {
            x: imageAspect > canvasAspect ? 1 : imageAspect / canvasAspect,
            y: imageAspect > canvasAspect ? canvasAspect / imageAspect : 1,
        };
    }

    private configureCanvasBlending(): void {
        this.gl.clearColor(0, 0, 0, 0);
        this.gl.clear(this.gl.COLOR_BUFFER_BIT);
        this.gl.enable(this.gl.BLEND);
        this.gl.blendFunc(this.gl.ONE, this.gl.ONE_MINUS_SRC_ALPHA);
    }

    private drawTexturedQuad(scaleX: number, scaleY: number): void {
        const gl = this.gl;
        gl.useProgram(this.prog);
        gl.uniform2f(this.uScale, scaleX, scaleY);
        gl.uniform1f(this.uOpacity, this.opacity);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.tex);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.canvas.removeEventListener('webglcontextlost', this.handleContextLost, false);
        if (this.tex) this.gl.deleteTexture(this.tex);
        this.gl.deleteProgram(this.prog);
        this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
}

function restoreCaptureFramebuffer(
    gl: WebGL2RenderingContext,
    previous: WebGLFramebuffer | null,
    framebuffer: WebGLFramebuffer,
): void {
    gl.bindFramebuffer(gl.FRAMEBUFFER, previous);
    gl.deleteFramebuffer(framebuffer);
}
