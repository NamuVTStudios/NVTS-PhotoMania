import type {
    RendererBackend,
    RendererFailureAware,
    RendererRecoveryAware,
    RendererSnapshot,
} from './RendererBackend';
import type { RendererProvider } from './RendererProvider';

function describeError(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}

/**
 * Keeps pointer input attached to the original canvas while replacing only the
 * backend-owned output canvas. Every provider attempt receives a fresh canvas.
 */
export class RendererCoordinator implements RendererBackend, RendererRecoveryAware {
    private backend: RendererBackend | null = null;
    private activeSurface: HTMLCanvasElement | null = null;
    private activeProviderIndex = -1;
    private lastKind: RendererBackend['kind'] = 'webgpu';
    private documentWidth = 0;
    private documentHeight = 0;
    private opacity = 1;
    private generation = 0;
    private recovering = false;
    private rebuilding = false;
    private destroyed = false;
    private recoveryFailure: unknown = null;
    private recoveryPromise: Promise<void> | null = null;
    private recoveryHandler: (() => void | Promise<void>) | null = null;
    private viewObserver: MutationObserver | null = null;
    private lifecycleObserver: MutationObserver | null = null;

    private readonly pageHideHandler = (event: PageTransitionEvent): void => {
        if (event.persisted) return;
        this.destroy();
    };

    private constructor(
        private readonly inputCanvas: HTMLCanvasElement,
        private readonly surfaceHost: HTMLElement,
        private readonly providers: readonly RendererProvider[],
    ) {
        this.observeInputAndLifecycle();
    }

    static async create(
        inputCanvas: HTMLCanvasElement,
        surfaceHost: HTMLElement,
        providers: readonly RendererProvider[],
    ): Promise<RendererCoordinator> {
        const coordinator = new RendererCoordinator(inputCanvas, surfaceHost, providers);
        try {
            await coordinator.initialize();
            return coordinator;
        } catch (error) {
            coordinator.destroy();
            throw error;
        }
    }

    get kind(): RendererBackend['kind'] {
        return this.backend?.kind ?? this.lastKind;
    }

    setRecoveryHandler(handler: () => void | Promise<void>): void {
        this.recoveryHandler = handler;
    }

    ensureSize(width: number, height: number): void {
        this.documentWidth = width;
        this.documentHeight = height;
        this.runBackendOperation((backend) => backend.ensureSize(width, height));
    }

    writeRegion(
        x: number,
        y: number,
        width: number,
        height: number,
        pixels: Uint8Array,
        bytesPerRow: number,
    ): void {
        this.runBackendOperation((backend) => {
            backend.writeRegion(x, y, width, height, pixels, bytesPerRow);
        });
    }

    setOpacity(value: number): void {
        this.opacity = Math.min(1, Math.max(0, value));
        this.runBackendOperation((backend) => backend.setOpacity(this.opacity));
    }

    async capturePixels(): Promise<RendererSnapshot> {
        const pendingRecovery = this.recoveryPromise;
        if (pendingRecovery) await pendingRecovery;
        if (this.destroyed || !this.backend) {
            throw new Error('No hay un renderer disponible para capturar el lienzo.');
        }

        const backend = this.backend;
        const generation = this.generation;
        try {
            const snapshot = await backend.capturePixels();
            if (generation !== this.generation || backend !== this.backend || this.recovering) {
                throw new Error('La captura se descarto porque el renderer cambio durante la lectura.');
            }
            return snapshot;
        } catch (error) {
            if (backend === this.backend) this.handleBackendFailure(backend, error);
            const recovery = this.recoveryPromise;
            if (!recovery) throw error;
            await recovery;
            return this.captureRecoveredPixels();
        }
    }

    private async captureRecoveredPixels(): Promise<RendererSnapshot> {
        if (this.destroyed || !this.backend) {
            throw new Error('No hay un renderer disponible despues de la recuperacion.');
        }

        const backend = this.backend;
        const generation = this.generation;
        try {
            const snapshot = await backend.capturePixels();
            if (generation !== this.generation || backend !== this.backend || this.recovering) {
                throw new Error('La captura se descarto porque el renderer volvio a cambiar.');
            }
            return snapshot;
        } catch (error) {
            if (backend === this.backend) this.handleBackendFailure(backend, error);
            throw error;
        }
    }

    render(): void {
        this.runBackendOperation((backend) => {
            this.syncActiveSurfaceView();
            backend.render();
            this.syncInputBackingSize();
        });
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.generation += 1;
        this.viewObserver?.disconnect();
        this.lifecycleObserver?.disconnect();
        if (typeof window !== 'undefined') {
            window.removeEventListener('pagehide', this.pageHideHandler);
        }
        this.destroyBackend(this.backend);
        this.backend = null;
        this.activeSurface?.remove();
        this.activeSurface = null;
    }

    private async initialize(): Promise<void> {
        const failures: string[] = [];

        for (let index = 0; index < this.providers.length; index += 1) {
            if (this.destroyed) throw new Error('El editor se cerro durante la inicializacion del renderer.');
            const provider = this.providers[index];
            if (!this.isSupported(provider)) continue;

            let surface: HTMLCanvasElement | null = null;
            let backend: RendererBackend | null = null;
            try {
                surface = this.createSurface(provider.id);
                backend = await provider.create(surface);
                if (this.destroyed) throw new Error('El editor se cerro durante la inicializacion del renderer.');
                this.activateBackend(backend, surface, index);
                return;
            } catch (error) {
                this.destroyBackend(backend);
                surface?.remove();
                failures.push(`${provider.id}: ${describeError(error)}`);
            }
        }

        const details = failures.length > 0 ? failures.join(' | ') : 'ningun proveedor esta disponible';
        throw new Error(`No se pudo inicializar ningun backend grafico. ${details}`);
    }

    private isSupported(provider: RendererProvider): boolean {
        try {
            return provider.isSupported();
        } catch (error) {
            console.warn(`No se pudo comprobar el proveedor ${provider.id}:`, error);
            return false;
        }
    }

    private createSurface(providerId: string): HTMLCanvasElement {
        const surface = this.inputCanvas.ownerDocument.createElement('canvas');
        surface.className = 'renderer-display-canvas';
        surface.setAttribute('aria-hidden', 'true');
        surface.dataset.rendererKind = providerId;
        this.syncSurfaceStyle(surface);
        this.surfaceHost.append(surface);
        return surface;
    }

    private activateBackend(
        backend: RendererBackend,
        surface: HTMLCanvasElement,
        providerIndex: number,
    ): void {
        this.backend = backend;
        this.activeSurface = surface;
        this.activeProviderIndex = providerIndex;
        this.lastKind = backend.kind;
        this.syncActiveSurfaceView();

        const failureAware = backend as RendererBackend & Partial<RendererFailureAware>;
        failureAware.setFailureHandler?.((error) => this.handleBackendFailure(backend, error));
    }

    private runBackendOperation(operation: (backend: RendererBackend) => void): void {
        const backend = this.backend;
        if (this.destroyed || !backend) return;
        if (this.rebuilding && this.recoveryFailure) return;

        try {
            operation(backend);
        } catch (error) {
            if (this.rebuilding) {
                this.recoveryFailure = error;
                return;
            }
            this.handleBackendFailure(backend, error);
        }
    }

    private handleBackendFailure(backend: RendererBackend, error: unknown): void {
        if (this.destroyed || backend !== this.backend) return;
        if (this.rebuilding) {
            this.recoveryFailure = error;
            return;
        }
        if (this.recovering) return;
        this.beginRecovery(error);
    }

    private beginRecovery(error: unknown): void {
        if (this.destroyed || this.recovering) return;

        const failedBackend = this.backend;
        const failedSurface = this.activeSurface;
        const nextProviderIndex = this.activeProviderIndex + 1;

        this.backend = null;
        this.activeSurface = null;
        this.recovering = true;
        this.recoveryFailure = null;
        this.inputCanvas.dataset.rendererStatus = 'recovering';
        const status = this.inputCanvas.ownerDocument.getElementById('status');
        if (status) status.textContent = `Recuperando renderer desde ${this.lastKind}...`;
        this.generation += 1;
        this.destroyBackend(failedBackend);
        failedSurface?.remove();

        const recovery = this.recoverFromNextProvider(nextProviderIndex, error);
        this.recoveryPromise = recovery;
        void recovery.catch((failure) => this.reportRecoveryFailure(failure));
    }

    private async recoverFromNextProvider(startIndex: number, originalError: unknown): Promise<void> {
        const failures = [`${this.lastKind}: ${describeError(originalError)}`];

        for (let index = startIndex; index < this.providers.length; index += 1) {
            if (this.destroyed) throw new Error('El editor se cerro durante la recuperacion.');
            const provider = this.providers[index];
            if (!this.isSupported(provider)) continue;

            let surface: HTMLCanvasElement | null = null;
            let backend: RendererBackend | null = null;

            try {
                surface = this.createSurface(provider.id);
                backend = await provider.create(surface);
                if (this.destroyed) throw new Error('El editor se cerro durante la recuperacion.');
                if (this.documentWidth > 0 && this.documentHeight > 0) {
                    backend.ensureSize(this.documentWidth, this.documentHeight);
                }
                backend.setOpacity(this.opacity);
                this.activateBackend(backend, surface, index);

                this.recoveryFailure = null;
                this.rebuilding = true;
                if (this.recoveryHandler) {
                    await this.recoveryHandler();
                } else {
                    backend.render();
                }
                if (this.destroyed) throw new Error('El editor se cerro durante la reconstruccion del lienzo.');
                if (this.recoveryFailure) throw this.recoveryFailure;

                this.rebuilding = false;
                this.recovering = false;
                this.recoveryPromise = null;
                this.syncInputBackingSize();
                this.inputCanvas.dataset.rendererKind = backend.kind;
                this.inputCanvas.dataset.rendererStatus = 'ready';
                return;
            } catch (error) {
                this.rebuilding = false;
                this.recoveryFailure = null;
                if (backend === this.backend) {
                    this.backend = null;
                    this.activeSurface = null;
                }
                this.destroyBackend(backend);
                surface?.remove();
                failures.push(`${provider.id}: ${describeError(error)}`);
            }
        }

        this.recovering = false;
        this.recoveryPromise = null;
        throw new Error(`Se agotaron los backends graficos disponibles. El documento sigue en memoria. ${failures.join(' | ')}`);
    }

    private syncActiveSurfaceView(): void {
        if (this.activeSurface) this.syncSurfaceStyle(this.activeSurface);
    }

    private syncSurfaceStyle(surface: HTMLCanvasElement): void {
        const sourceStyle = this.inputCanvas.style;
        const width = sourceStyle.width || '100%';
        const height = sourceStyle.height || '100%';
        const numericWidth = width.trim().endsWith('px') ? Number.parseFloat(width) : Number.NaN;
        const numericHeight = height.trim().endsWith('px') ? Number.parseFloat(height) : Number.NaN;

        surface.style.position = 'absolute';
        surface.style.left = '50%';
        surface.style.top = '50%';
        surface.style.marginLeft = Number.isFinite(numericWidth) ? `${-numericWidth / 2}px` : '-50%';
        surface.style.marginTop = Number.isFinite(numericHeight) ? `${-numericHeight / 2}px` : '-50%';
        surface.style.width = width;
        surface.style.height = height;
        surface.style.maxWidth = 'none';
        surface.style.maxHeight = 'none';
        surface.style.flex = 'none';
        surface.style.objectFit = 'contain';
        surface.style.transform = sourceStyle.transform || 'none';
        surface.style.transformOrigin = sourceStyle.transformOrigin || 'center center';
        surface.dataset.renderScale = this.inputCanvas.dataset.renderScale || '1';
    }

    private syncInputBackingSize(): void {
        const surface = this.activeSurface;
        if (!surface) return;
        if (this.inputCanvas.width !== surface.width) this.inputCanvas.width = surface.width;
        if (this.inputCanvas.height !== surface.height) this.inputCanvas.height = surface.height;
    }

    private observeInputAndLifecycle(): void {
        const documentRoot = this.inputCanvas.ownerDocument.documentElement;
        const canObserveDom = typeof MutationObserver !== 'undefined'
            && typeof this.inputCanvas.addEventListener === 'function'
            && documentRoot?.nodeType === 1;

        if (canObserveDom) {
            this.viewObserver = new MutationObserver(() => this.syncActiveSurfaceView());
            this.viewObserver.observe(this.inputCanvas, {
                attributes: true,
                attributeFilter: ['style', 'data-render-scale'],
            });

            this.lifecycleObserver = new MutationObserver(() => {
                if (this.inputCanvas.isConnected && this.surfaceHost.isConnected) return;
                this.destroy();
            });
            this.lifecycleObserver.observe(documentRoot, { childList: true, subtree: true });
        }

        if (typeof window !== 'undefined') {
            window.addEventListener('pagehide', this.pageHideHandler);
        }
    }

    private destroyBackend(backend: RendererBackend | null): void {
        if (!backend) return;
        try {
            backend.destroy();
        } catch (error) {
            console.warn('No se pudieron liberar todos los recursos del renderer:', error);
        }
    }

    private reportRecoveryFailure(error: unknown): void {
        const message = describeError(error);
        this.inputCanvas.dataset.rendererStatus = 'failed';
        const status = this.inputCanvas.ownerDocument.getElementById('status');
        if (status) {
            status.textContent = `Error de renderizado: ${message}. El documento permanece en memoria.`;
        }
        console.error('PhotoMania no pudo recuperar el renderer:', error);
    }
}