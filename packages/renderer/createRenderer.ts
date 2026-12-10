import type { RendererBackend } from './RendererBackend';
import { createRendererFromProviders } from './RendererProviders';

/** Selects a resilient renderer while preserving the editor input canvas. */
export async function createRenderer(canvas: HTMLCanvasElement): Promise<RendererBackend> {
    const surfaceHost = canvas.parentElement?.querySelector<HTMLElement>('#renderer-surface-host');
    if (!surfaceHost) {
        throw new Error('No se encontro el contenedor de salida del renderer en el escenario del lienzo.');
    }
    return createRendererFromProviders(canvas, surfaceHost);
}