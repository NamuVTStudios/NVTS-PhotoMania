import type { DecodedRasterImage } from './InterchangeFormats';
import { extractPdfCompatibleAiPayload } from './LayeredInterchangeFormats';
import type { VectorShape } from '@nvts/shared';

const PDFJS_VERSION = '6.5.438';
const PDFJS_CDN_BASES = [
    `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/`,
    `https://unpkg.com/pdfjs-dist@${PDFJS_VERSION}/build/`,
] as const;
const MAX_PIXELS = 100_000_000;
const MAX_EDGE = 12_000;

interface PdfViewport { width: number; height: number }
interface PdfPage {
    getViewport(options: { scale: number }): PdfViewport;
    render(options: { canvasContext: CanvasRenderingContext2D; viewport: PdfViewport; canvas: HTMLCanvasElement }): { promise: Promise<void> };
}
interface PdfDocument {
    numPages: number;
    getPage(pageNumber: number): Promise<PdfPage>;
}
interface PdfLoadingTask {
    promise: Promise<PdfDocument>;
    destroy(): Promise<void>;
}
interface PdfJsModule {
    GlobalWorkerOptions: { workerSrc: string };
    getDocument(options: { data: Uint8Array; isEvalSupported: boolean; enableXfa: boolean; useWorkerFetch: boolean }): PdfLoadingTask;
}

interface PdfJsRuntime {
    module: PdfJsModule;
    workerUrl: string;
}

/**
    * Renders the PDF-compatible portion embedded in an Illustrator .ai file.
    * Illustrator's native PGF data is proprietary; this imports its PDF page as a raster.
    */
export async function renderPdfCompatibleAi(bytes: Uint8Array): Promise<DecodedRasterImage | null> {
    const pdfBytes = extractPdfCompatibleAiPayload(bytes);
    if (!pdfBytes) return null;
    if (pdfBytes.length > 150 * 1024 * 1024) throw new Error('La sección PDF del AI supera el límite de 150 MiB.');

    const runtime = await loadPdfJs();
    runtime.module.GlobalWorkerOptions.workerSrc = runtime.workerUrl;
    const task = runtime.module.getDocument({
        data: new Uint8Array(pdfBytes),
        isEvalSupported: false,
        enableXfa: false,
        useWorkerFetch: true,
    });
    let document: PdfDocument | null = null;
    try {
        document = await task.promise;
        if (document.numPages < 1) throw new Error('El AI no contiene una página PDF para importar.');
        const page = await document.getPage(1);
        const naturalViewport = page.getViewport({ scale: 1 });
        const scale = Math.min(
            1,
            MAX_EDGE / Math.max(naturalViewport.width, naturalViewport.height),
            Math.sqrt(MAX_PIXELS / (naturalViewport.width * naturalViewport.height)),
        );
        const viewport = page.getViewport({ scale });
        const width = Math.max(1, Math.floor(viewport.width));
        const height = Math.max(1, Math.floor(viewport.height));
        if (width * height > MAX_PIXELS) throw new Error('La página AI supera el límite de píxeles de importación.');

        const canvas = globalThis.document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('No se pudo preparar el lienzo para renderizar el documento AI.');
        await page.render({ canvasContext: context, viewport, canvas }).promise;
        const image = context.getImageData(0, 0, width, height);
        return {
            width,
            height,
            pixels: new Uint8Array(image.data.buffer.slice(image.data.byteOffset, image.data.byteOffset + image.data.byteLength)),
        };
    } catch (error) {
        if (error instanceof Error && /PDF|AI|página|límite|lienzo/i.test(error.message)) throw error;
        throw new Error('No se pudo renderizar la vista PDF del AI. Comprobá que el archivo se haya guardado con «Create PDF Compatible File» y que el navegador pueda descargar el motor PDF.js.');
    } finally {
        await task.destroy().catch(() => undefined);
    }
}

async function loadPdfJs(): Promise<PdfJsRuntime> {
    const failures: string[] = [];
    for (const baseUrl of PDFJS_CDN_BASES) {
        try {
            const moduleUrl = `${baseUrl}pdf.mjs`;
            const workerUrl = `${baseUrl}pdf.worker.mjs`;
            const module = await import(/* @vite-ignore */ moduleUrl) as PdfJsModule;
            return { module, workerUrl };
        } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error));
        }
    }
    throw new Error(`No se pudo cargar PDF.js desde los distribuidores disponibles. ${failures.join(' | ')}`);
}


const PDFJS_LEGACY_VERSION = '3.11.174';
const PDFJS_LEGACY_BASES = [
    `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_LEGACY_VERSION}/`,
    `https://unpkg.com/pdfjs-dist@${PDFJS_LEGACY_VERSION}/`,
] as const;

interface LegacyViewport { width: number; height: number }
interface LegacyOperatorList { fnArray: number[]; argsArray: unknown[] }
interface LegacyPage {
    commonObjs: unknown;
    objs: unknown;
    getViewport(options: { scale: number }): LegacyViewport;
    getOperatorList(): Promise<LegacyOperatorList>;
}
interface LegacyDocument {
    numPages: number;
    getPage(pageNumber: number): Promise<LegacyPage>;
}
interface LegacyLoadingTask {
    promise: Promise<LegacyDocument>;
    destroy(): Promise<void>;
}
interface LegacySvgGraphics {
    embedFonts: boolean;
    getSVG(operatorList: LegacyOperatorList, viewport: LegacyViewport): Promise<SVGSVGElement>;
}
interface LegacyPdfJsModule {
    GlobalWorkerOptions: { workerSrc: string };
    getDocument(options: Record<string, unknown>): LegacyLoadingTask;
    SVGGraphics: new (commonObjects: unknown, pageObjects: unknown, forceDataSchema?: boolean) => LegacySvgGraphics;
}
interface LegacyPdfJsRuntime {
    module: LegacyPdfJsModule;
    packageUrl: string;
}

export interface DecodedAiVectorImport {
    readonly preview: DecodedRasterImage;
    /** Raster-only PDF objects retained separately from editable vector paths. */
    readonly unsupportedPreview?: DecodedRasterImage | null;
    readonly vectorShapes: VectorShape[];
    readonly unsupportedElements: number;
    readonly vectorConversionWarning?: string;
}

/** Converts PDF-compatible Illustrator page paths into editable PhotoMania vector shapes. */
export async function renderPdfCompatibleAiAsVectors(bytes: Uint8Array): Promise<DecodedAiVectorImport | null> {
    const pdfBytes = extractPdfCompatibleAiPayload(bytes);
    if (!pdfBytes) return null;
    if (pdfBytes.length > 150 * 1024 * 1024) throw new Error('La sección PDF del AI supera el límite de 150 MiB.');

    let runtime: LegacyPdfJsRuntime;
    try {
        runtime = await loadLegacyPdfJs();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return createRasterAiFallback(bytes, `No se pudo cargar el conversor vectorial del PDF. ${message}`);
    }

    runtime.module.GlobalWorkerOptions.workerSrc = `${runtime.packageUrl}legacy/build/pdf.worker.min.js`;
    const task = runtime.module.getDocument({
        data: new Uint8Array(pdfBytes),
        isEvalSupported: false,
        fontExtraProperties: true,
        isOffscreenCanvasSupported: false,
        cMapUrl: `${runtime.packageUrl}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${runtime.packageUrl}standard_fonts/`,
    });

    let fallbackWarning: string | null = null;
    try {
        const pdfDocument = await task.promise;
        if (pdfDocument.numPages < 1) throw new Error('El AI no contiene páginas PDF para importar.');
        const page = await pdfDocument.getPage(1);
        const naturalViewport = page.getViewport({ scale: 1 });
        const scale = Math.min(
            1,
            MAX_EDGE / Math.max(naturalViewport.width, naturalViewport.height),
            Math.sqrt(MAX_PIXELS / (naturalViewport.width * naturalViewport.height)),
        );
        const viewport = page.getViewport({ scale });
        const width = Math.max(1, Math.floor(viewport.width));
        const height = Math.max(1, Math.floor(viewport.height));
        const operatorList = await page.getOperatorList();
        const graphics = new runtime.module.SVGGraphics(page.commonObjs, page.objs, true);
        graphics.embedFonts = true;
        const svg = await graphics.getSVG(operatorList, viewport);
        const extracted = await svgElementToVectorShapes(svg, width, height);

        if (extracted.vectorShapes.length > 0 || extracted.unsupportedPreview) {
            const unsupportedPreview = extracted.unsupportedPreview ?? null;
            return {
                preview: unsupportedPreview ?? { width, height, pixels: new Uint8Array(0) },
                unsupportedPreview,
                vectorShapes: extracted.vectorShapes,
                unsupportedElements: extracted.unsupportedElements,
            };
        }
        fallbackWarning = 'El PDF compatible no contiene trazados recuperables; se abrió su composición completa como una capa rasterizada.';
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        fallbackWarning = `No se pudo reconstruir el contenido vectorial del PDF. ${message}`;
    } finally {
        await task.destroy().catch(() => undefined);
    }

    return createRasterAiFallback(bytes, fallbackWarning ?? 'No se pudieron recuperar trazados vectoriales del AI.');
}

async function createRasterAiFallback(bytes: Uint8Array, warning: string): Promise<DecodedAiVectorImport | null> {
    const preview = await renderPdfCompatibleAi(bytes);
    if (!preview) return null;
    return {
        preview,
        vectorShapes: [],
        unsupportedElements: 1,
        vectorConversionWarning: warning,
    };
}

let legacyPdfJsPromise: Promise<LegacyPdfJsRuntime> | null = null;

async function loadLegacyPdfJs(): Promise<LegacyPdfJsRuntime> {
    if (legacyPdfJsPromise) return legacyPdfJsPromise;
    legacyPdfJsPromise = loadLegacyPdfJsScript();
    try {
        return await legacyPdfJsPromise;
    } catch (error) {
        legacyPdfJsPromise = null;
        throw error;
    }
}

async function loadLegacyPdfJsScript(): Promise<LegacyPdfJsRuntime> {
    const failures: string[] = [];
    for (const packageUrl of PDFJS_LEGACY_BASES) {
        try {
            await loadScript(`${packageUrl}legacy/build/pdf.min.js`);
            const module = (window as Window & { pdfjsLib?: LegacyPdfJsModule }).pdfjsLib;
            if (!module?.SVGGraphics) throw new Error('La versión PDF.js cargada no expone el conversor SVG.');
            return { module, packageUrl };
        } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error));
        }
    }
    throw new Error(`No se pudo cargar el conversor vectorial PDF.js. ${failures.join(' | ')}`);
}

function loadScript(source: string): Promise<void> {
    const existing = document.querySelector<HTMLScriptElement>(`script[data-nvts-pdfjs-legacy="${PDFJS_LEGACY_VERSION}"]`);
    if (existing?.dataset.loaded === 'true') return Promise.resolve();
    if (existing) return new Promise((resolve, reject) => {
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error(`No se pudo cargar ${source}.`)), { once: true });
    });

    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = source;
        script.async = true;
        script.dataset.nvtsPdfjsLegacy = PDFJS_LEGACY_VERSION;
        script.onload = () => {
            script.dataset.loaded = 'true';
            resolve();
        };
        script.onerror = () => {
            script.remove();
            reject(new Error(`No se pudo cargar ${source}.`));
        };
        document.head.append(script);
    });
}

async function svgElementToVectorShapes(
    svg: SVGSVGElement,
    documentWidth: number,
    documentHeight: number,
): Promise<{ vectorShapes: VectorShape[]; unsupportedElements: number; unsupportedPreview?: DecodedRasterImage }> {
    const host = document.createElement('div');
    Object.assign(host.style, {
        position: 'fixed',
        left: '-100000px',
        top: '0',
        width: `${documentWidth}px`,
        height: `${documentHeight}px`,
        overflow: 'hidden',
        visibility: 'visible',
        opacity: '0',
        pointerEvents: 'none',
    });
    svg.setAttribute('width', String(documentWidth));
    svg.setAttribute('height', String(documentHeight));
    if (!svg.hasAttribute('viewBox')) svg.setAttribute('viewBox', `0 0 ${documentWidth} ${documentHeight}`);
    host.append(svg);
    document.body.append(host);

    try {
        const vectorShapes: VectorShape[] = [];
        const paths = Array.from(svg.querySelectorAll('path'));
        const rasterRemainder = svg.cloneNode(true) as SVGSVGElement;
        const rasterPaths = Array.from(rasterRemainder.querySelectorAll('path'));
        const unsupportedNodes = Array.from(svg.querySelectorAll(
            'image, foreignObject, use, text, rect, circle, ellipse, line, polyline, polygon',
        )).filter(isVisiblePaintableSvgElement);
        let unsupportedElements = unsupportedNodes.length;
        let totalPoints = 0;

        for (const [index, path] of paths.entries()) {
            const rasterPath = rasterPaths[index];
            if (isNonPaintingSvgPath(path)) {
                // Keep definition geometry in the raster clone: masks, clips,
                // patterns and <use> references still need these paths.
                continue;
            }
            if (vectorShapes.length >= 20_000 || totalPoints >= 500_000) {
                unsupportedElements += paths.length - index;
                break;
            }

            let pathLength = 0;
            let matrix: DOMMatrix | null = null;
            try {
                pathLength = path.getTotalLength();
                matrix = path.getCTM();
            } catch {
                unsupportedElements++;
                continue;
            }
            if (!matrix || !Number.isFinite(pathLength) || pathLength <= 0) {
                unsupportedElements++;
                continue;
            }

            const remainingPoints = 500_000 - totalPoints;
            const sampleCount = Math.max(2, Math.min(2048, remainingPoints, Math.ceil(pathLength / 1.5) + 1));
            if (sampleCount < 2) {
                unsupportedElements++;
                continue;
            }
            const points = sampleSvgPath(path, matrix, pathLength, sampleCount);
            totalPoints += points.length;
            const bounds = getPointBounds(points);
            const style = getComputedStyle(path);
            const fill = style.fill || path.getAttribute('fill') || 'none';
            const stroke = style.stroke || path.getAttribute('stroke') || 'none';
            const fillEnabled = fill !== 'none';
            const strokeWidthValue = Number.parseFloat(style.strokeWidth || path.getAttribute('stroke-width') || '0');
            const strokeEnabled = stroke !== 'none' && Number.isFinite(strokeWidthValue) && strokeWidthValue > 0;

            if (!fillEnabled && !strokeEnabled) {
                rasterPath?.remove();
                continue;
            }
            if (fill.includes('url(') || stroke.includes('url(') || hasSvgNonVectorEffect(path)) {
                unsupportedElements++;
                continue;
            }

            const opacity = getSvgGroupOpacity(path) * Math.max(
                fillEnabled ? Number.parseFloat(style.fillOpacity || '1') : 0,
                strokeEnabled ? Number.parseFloat(style.strokeOpacity || '1') : 0,
            );
            const strokeScale = (Math.hypot(matrix.a, matrix.b) + Math.hypot(matrix.c, matrix.d)) / 2;
            const strokeWidth = Math.max(0, Number.parseFloat(style.strokeWidth || '0') * strokeScale);
            const pathData = path.getAttribute('d') ?? '';
            const isClosed = /[zZ]\s*$/.test(pathData.trim());
            const kind: VectorShape['kind'] = fillEnabled || isClosed ? 'polygon' : 'freehand';
            const color = strokeEnabled ? stroke : fill;
            vectorShapes.push({
                id: `ai-vector-${index + 1}`,
                kind,
                x: bounds.x,
                y: bounds.y,
                width: bounds.width,
                height: bounds.height,
                color: color === 'none' ? '#000000' : color,
                opacity: Math.max(0, Math.min(1, opacity)),
                strokeWidth,
                fillColor: fill,
                strokeColor: stroke,
                fillEnabled,
                strokeEnabled,
                lineCap: normalizeLineCap(style.strokeLinecap),
                lineJoin: normalizeLineJoin(style.strokeLinejoin),
                points,
            });
            rasterPath?.remove();
        }

        const unsupportedPreview = unsupportedElements > 0
            ? await rasterizeSvgRemainder(rasterRemainder, documentWidth, documentHeight)
            : undefined;
        return { vectorShapes, unsupportedElements, unsupportedPreview };
    } finally {
        host.remove();
    }
}

function isVisiblePaintableSvgElement(element: Element): boolean {
    if (isInsideNonPaintingDefinition(element)) return false;
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none') return false;
    const opacity = Number.parseFloat(style.opacity || '1');
    if (Number.isFinite(opacity) && opacity <= 0) return false;

    if (['image', 'foreignObject', 'use'].includes(element.localName.toLowerCase())) return true;
    const fillEnabled = (style.fill || element.getAttribute('fill') || 'black') !== 'none'
        && Number.parseFloat(style.fillOpacity || '1') > 0;
    const strokeWidth = Number.parseFloat(style.strokeWidth || element.getAttribute('stroke-width') || '0');
    const strokeEnabled = (style.stroke || element.getAttribute('stroke') || 'none') !== 'none'
        && Number.isFinite(strokeWidth)
        && strokeWidth > 0
        && Number.parseFloat(style.strokeOpacity || '1') > 0;
    return fillEnabled || strokeEnabled;
}

function isInsideNonPaintingDefinition(element: Element): boolean {
    let current: Element | null = element;
    while (current && current.localName.toLowerCase() !== 'svg') {
        if (['defs', 'clippath', 'mask', 'pattern', 'marker', 'symbol'].includes(current.localName.toLowerCase())) return true;
        current = current.parentElement;
    }
    return false;
}

async function rasterizeSvgRemainder(
    svg: SVGSVGElement,
    width: number,
    height: number,
): Promise<DecodedRasterImage> {
    const outputBytes = width * height * 4;
    if (!Number.isSafeInteger(outputBytes) || outputBytes > 256 * 1024 * 1024) {
        throw new Error('Los elementos PDF que requieren rasterización superan el límite seguro de 256 MiB.');
    }

    const serialized = new XMLSerializer().serializeToString(svg);
    const objectUrl = URL.createObjectURL(new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' }));
    const image = new Image();
    image.decoding = 'async';
    try {
        image.src = objectUrl;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('No se pudo crear el lienzo para conservar los objetos PDF no vectorizables.');
        context.clearRect(0, 0, width, height);
        context.drawImage(image, 0, 0, width, height);
        const imageData = context.getImageData(0, 0, width, height);
        const pixels = new Uint8Array(imageData.data.length);
        pixels.set(imageData.data);
        canvas.width = 0;
        canvas.height = 0;
        return { width, height, pixels };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`No se pudieron conservar los objetos PDF no vectorizables: ${message}`);
    } finally {
        URL.revokeObjectURL(objectUrl);
    }
}

function hasSvgNonVectorEffect(path: SVGPathElement): boolean {
    let current: Element | null = path;
    while (current && current.localName.toLowerCase() !== 'svg') {
        const style = getComputedStyle(current);
        const clipPath = style.getPropertyValue('clip-path') || current.getAttribute('clip-path') || 'none';
        const mask = style.getPropertyValue('mask') || current.getAttribute('mask') || 'none';
        const filter = style.getPropertyValue('filter') || current.getAttribute('filter') || 'none';
        const blend = style.getPropertyValue('mix-blend-mode') || 'normal';
        if (clipPath !== 'none' || mask !== 'none' || filter !== 'none' || blend !== 'normal') return true;
        current = current.parentElement;
    }
    return false;
}

function isNonPaintingSvgPath(path: SVGPathElement): boolean {
    let parent: Element | null = path.parentElement;
    while (parent) {
        if (['defs', 'clippath', 'mask', 'pattern', 'marker'].includes(parent.localName.toLowerCase())) return true;
        parent = parent.parentElement;
    }
    const visibility = getComputedStyle(path).visibility;
    return visibility === 'hidden' || visibility === 'collapse';
}

function sampleSvgPath(path: SVGPathElement, matrix: DOMMatrix, length: number, sampleCount: number): Array<{ x: number; y: number }> {
    const points: Array<{ x: number; y: number }> = [];
    for (let index = 0; index < sampleCount; index++) {
        const point = path.getPointAtLength(length * index / (sampleCount - 1));
        points.push({
            x: matrix.a * point.x + matrix.c * point.y + matrix.e,
            y: matrix.b * point.x + matrix.d * point.y + matrix.f,
        });
    }
    return points;
}

function getPointBounds(points: readonly { x: number; y: number }[]): { x: number; y: number; width: number; height: number } {
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return {
        x,
        y,
        width: Math.max(1, Math.max(...xs) - x),
        height: Math.max(1, Math.max(...ys) - y),
    };
}

function getSvgGroupOpacity(element: Element): number {
    let opacity = 1;
    let current: Element | null = element;
    while (current && current.localName.toLowerCase() !== 'svg') {
        const value = Number.parseFloat(getComputedStyle(current).opacity || '1');
        opacity *= Number.isFinite(value) ? value : 1;
        current = current.parentElement;
    }
    return Math.max(0, Math.min(1, opacity));
}

function normalizeLineCap(value: string): VectorShape['lineCap'] {
    if (value === 'butt' || value === 'square') return value;
    return 'round';
}

function normalizeLineJoin(value: string): VectorShape['lineJoin'] {
    if (value === 'miter' || value === 'bevel') return value;
    return 'round';
}
