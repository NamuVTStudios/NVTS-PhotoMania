import type { RendererProvider } from './RendererProvider';
import type { RendererBackend } from './RendererBackend';
import { WebGPURenderer } from './webgpu/WebGPURenderer';
import { WebGL2Renderer } from './webgl2/WebGL2Renderer';
import { CanvasKitRenderer } from './canvaskit/CanvasKitRenderer';
import { RendererCoordinator } from './RendererCoordinator';

export const rendererProviders: readonly RendererProvider[] = [
    {
        id: 'webgpu',
        isSupported: () => typeof navigator !== 'undefined' && 'gpu' in navigator,
        create: (canvas: HTMLCanvasElement) => WebGPURenderer.create(canvas),
    },
    {
        id: 'canvaskit',
        isSupported: () => typeof document !== 'undefined',
        create: (canvas: HTMLCanvasElement) => CanvasKitRenderer.create(canvas),
    },
    {
        id: 'webgl2',
        isSupported: () => true,
        create: async (canvas: HTMLCanvasElement) => WebGL2Renderer.create(canvas),
    },
];

export async function createRendererFromProviders(
    inputCanvas: HTMLCanvasElement,
    surfaceHost: HTMLElement,
): Promise<RendererBackend> {
    return RendererCoordinator.create(inputCanvas, surfaceHost, rendererProviders);
}