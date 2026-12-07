// History actions and document file operations.
import { AppSamplingFeatures } from './AppSamplingFeatures';
import { DocumentController, type LayerNode, type UnpackedDocument } from '@nvts/document-model';
import { readPreferences } from '../panels/PreferencesPanel';
import { decodePsdLayerStack, decodeKraLayerStack, renderPdfCompatibleAiAsVectors, type ImportedLayeredDocument, type ImportedPixelRegion, type ImportedRasterLayer, documentFormats, saveToDisk, rememberRecentProject, supportsFileSystemAccess } from '@nvts/storage';
import type { Tool } from './AppBase';
import { isPixelShapeTool } from '../tools/ToolsBase';
import { shouldUsePointerUpSample } from '../tools/TabletInput';
import { documentNameFromFile } from './AppUtilities';
import { getLocaleController } from '@nvts/shared-ui';
import { rasterizeVectorShapes } from '@nvts/vector';
import { rasterizeKraSvg } from './KraSvgRasterizer';

function countImportedPaintLayers(layers: readonly ImportedRasterLayer[]): number {
    return layers.reduce((count, layer) => count + (layer.kind === 'group' ? 0 : 1) + countImportedPaintLayers(layer.children), 0);
}

function countImportedVectorShapes(layers: readonly ImportedRasterLayer[]): number {
    return layers.reduce((count, layer) => count + (layer.vectorShapes?.length ?? 0) + countImportedVectorShapes(layer.children), 0);
}

export class AppFileFeatures extends AppSamplingFeatures {
    private lastLayeredImportError: string | null = null;
    protected doUndo(): void {
            if (!this.prepareHistoryNavigation() || this.blockForUnappliedMaskChanges('deshacer')) return;
            this.handleHistoryResult(this.ctl.undo());
            this.updateHistoryUI();
        }

    protected doRedo(): void {
            if (!this.prepareHistoryNavigation() || this.blockForUnappliedMaskChanges('rehacer')) return;
            this.handleHistoryResult(this.ctl.redo());
            this.updateHistoryUI();
        }

    protected clearHistoryFromMenu(): void {
            if (!this.prepareHistoryNavigation() || this.blockForUnappliedMaskChanges('vaciar el historial')) return;
            this.ctl.clearHistory();
            this.updateHistoryUI();
            this.q<HTMLElement>('#status').textContent = 'Se eliminó el historial de deshacer. Esta acción no se puede deshacer.';
        }

    protected handleHistoryResult(kind: 'pixels' | 'structure' | null): void {
        if (kind === 'pixels') return this.renderFrame();
        if (kind === 'structure') this.refreshAfterStructuralHistory();
    }

    protected refreshAfterStructuralHistory(): void {
            if (!this.ctl.find(this.activeId)) this.activeId = this.topRaster()?.id ?? '';
            this.syncUI(); this.scheduleRefresh();
        }

    protected async save(asNew: boolean): Promise<void> {
            if (this.stroke || this.blockForUnappliedMaskChanges('guardar')) return;
            try { await this.saveDocument(asNew); }
            catch (error) { this.fail(error); }
        }

    protected async saveDocument(asNew: boolean): Promise<void> {
            const doc = this.ctl.doc;
            const read = (layer: LayerNode) => this.ctl.readPixels(layer);
            const encode = (document: DocumentController['doc'], readPixels: (layer: LayerNode) => Uint8Array | null) =>
                documentFormats.findWriter('.nvtsphoto').encode(document, readPixels);
            const handle = await saveToDisk(doc, read, asNew ? undefined : this.fileHandle ?? undefined, encode);
            if (supportsFileSystemAccess() && !handle) return;
            if (handle) this.fileHandle = handle;
            this.syncDocumentHeader();
            const bytes = encode(doc, read);
            if (readPreferences().rememberRecentProjects) await this.rememberSavedProject(doc, bytes);
            this.q<HTMLElement>('#status').textContent = `Guardado · ${doc.width}×${doc.height}`;
        }

    protected async rememberSavedProject(doc: DocumentController['doc'], bytes: Uint8Array): Promise<void> {
            await rememberRecentProject(doc, bytes).catch((error) => console.warn('El archivo se guardó, pero no se pudo actualizar Proyectos recientes:', error));
        }

    protected override async openInitialFile(file: File | undefined, fallbackName: string): Promise<void> {
            if (!file) return;
            if (/\.nvtsphoto$/i.test(file.name)) {
                await this.openNativeProjectFile(file, fallbackName);
                return;
            }
            await this.openImageAsDocument(file);
        }

    protected async open(): Promise<void> {
            if (this.stroke || this.blockForUnappliedMaskChanges('abrir otro documento')) return;
            try { await this.openDocument(); }
            catch (error) { this.fail(error); }
        }

    protected async openDocument(): Promise<void> {
            const selected = await this.pickDocumentFile();
            if (!selected) return;
            if (!/\.nvtsphoto$/i.test(selected.file.name)) {
                await this.openImageAsDocument(selected.file);
                return;
            }
            const bytes = new Uint8Array(await selected.file.arrayBuffer());
            const unpacked = documentFormats.findReader(bytes, selected.file.name).decode(bytes);
            this.fileHandle = selected.handle;
            const documentName = documentNameFromFile(selected.file.name);
            if (documentName) unpacked.doc.name = documentName;
            this.setDocument(this.documentLifecycle.fromUnpacked(this.engine.module, unpacked));
            await this.refreshLinkedFileLayers(false);
            await this.rememberOpenedProject();
        }

    protected async pickDocumentFile(): Promise<{ file: File; handle: FileSystemFileHandle | null } | null> {
            if (typeof window.showOpenFilePicker === 'function') {
                try {
                    const [handle] = await window.showOpenFilePicker({
                        multiple: false,
                        types: [
                            { description: 'Proyecto NVTS PhotoMania', accept: { 'application/x-nvtsphoto': ['.nvtsphoto'] } },
                            { description: 'Imágenes', accept: {
                                'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'], 'image/gif': ['.gif'],
                                'image/svg+xml': ['.svg'], 'image/webp': ['.webp'], 'image/bmp': ['.bmp'],
                                'image/tiff': ['.tif', '.tiff'],
                                'image/vnd.adobe.photoshop': ['.psd'], 'application/postscript': ['.ai'],
                                'application/x-krita': ['.kra'],
                            } },
                        ],
                    });
                    return handle ? { file: await handle.getFile(), handle } : null;
                } catch (error) {
                    if (error instanceof DOMException && error.name === 'AbortError') return null;
                    throw error;
                }
            }
            return new Promise((resolve) => {
                const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.nvtsphoto,image/*,.psd,.ai,.kra' });
                input.onchange = () => resolve(input.files?.[0] ? { file: input.files[0], handle: null } : null);
                input.addEventListener('cancel', () => resolve(null), { once: true });
                input.click();
            });
        }

    protected async openImageAsDocument(file: File): Promise<void> {
            const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
            this.lastLayeredImportError = null;
            const layered = await this.readLayeredImport(file, extension);
            if (layered && countImportedPaintLayers(layered.layers) > 0) {
                const layerCount = countImportedPaintLayers(layered.layers);
                const choice = await this.chooseLayerImportMode(file.name, layerCount, layered.unsupportedLayers);
                if (choice === 'cancel') return;
                if (choice === 'layers') {
                    this.openLayeredImport(file, layered, layerCount);
                    await this.rememberOpenedProject();
                    return;
                }
            }

            const dimensions = await this.getImageFileDimensions(file);
            this.newDocument(dimensions.width, dimensions.height, documentNameFromFile(file.name) || 'Imagen importada');
            await this.importImage(file);
            const flattenNote = layered?.unsupportedLayers
                ? ` Se importó la composición porque ${layered.unsupportedLayers} capas no usan un tipo compatible.`
                : '';
            const importErrorNote = this.lastLayeredImportError
                ? ` No se pudo reconstruir el árbol de capas (${this.lastLayeredImportError}). Se abrió la composición aplanada.`
                : '';
            this.q<HTMLElement>('#status').textContent = `${this.describeImportedImage(file, false)}${flattenNote}${importErrorNote}`;
            await this.rememberOpenedProject();
        }

    private async rasterizeKraSvgFallbacks(imported: ImportedLayeredDocument): Promise<ImportedLayeredDocument> {
            const rasterizeLayer = async (source: ImportedRasterLayer): Promise<ImportedRasterLayer> => {
                const children = await Promise.all(source.children.map(rasterizeLayer));
                if (!source.vectorSvg) return { ...source, children };
                const pixels = await rasterizeKraSvg(source.vectorSvg, imported.width, imported.height);
                const hasVisiblePixel = pixels.some((value, index) => index % 4 === 3 && value > 0);
                if (!hasVisiblePixel) throw new Error(`La capa vectorial «${source.name}» no produjo píxeles visibles al rasterizarse.`);
                return { ...source, vectorSvg: undefined, pixels, bounds: { x: 0, y: 0, width: imported.width, height: imported.height }, children };
            };
            return { ...imported, layers: await Promise.all(imported.layers.map(rasterizeLayer)) };
        }

    private async readLayeredImport(file: File, extension: string): Promise<ImportedLayeredDocument | null> {
            if (extension !== 'psd' && extension !== 'kra' && extension !== 'ai') return null;
            const bytes = new Uint8Array(await file.arrayBuffer());
            try {
                if (extension === 'psd') return decodePsdLayerStack(bytes);
                if (extension === 'kra') return await this.rasterizeKraSvgFallbacks(decodeKraLayerStack(bytes));
                const imported = await renderPdfCompatibleAiAsVectors(bytes);
                if (!imported) return null;
                const hasEditableVectors = imported.vectorShapes.length > 0;
                const rasterRemainder = imported.unsupportedPreview?.pixels.length
                    ? imported.unsupportedPreview
                    : !hasEditableVectors && imported.preview.pixels.length
                        ? imported.preview
                        : null;
                const layers: ImportedRasterLayer[] = [];
                if (rasterRemainder) {
                    layers.push({
                        kind: 'paint',
                        name: `${documentNameFromFile(file.name) || 'Ilustración AI'} (elementos PDF rasterizados)`,
                        visible: true,
                        locked: false,
                        opacity: 1,
                        blendMode: 'normal',
                        pixels: rasterRemainder.pixels,
                        children: [],
                    });
                }
                if (hasEditableVectors) {
                    layers.push({
                        kind: 'vector',
                        name: `${documentNameFromFile(file.name) || 'Ilustración AI'} (trazados vectoriales)`,
                        visible: true,
                        locked: false,
                        opacity: 1,
                        blendMode: 'normal',
                        vectorShapes: imported.vectorShapes,
                        children: [],
                    });
                }
                const unsupportedDetails = imported.unsupportedElements > 0
                    ? [rasterRemainder
                        ? `${imported.unsupportedElements} elementos PDF no se pudieron convertir en trazados editables; se conservaron visualmente en una capa rasterizada separada. Los trazados compatibles permanecen como vectores editables.`
                        : imported.vectorConversionWarning ?? `${imported.unsupportedElements} elementos PDF no pudieron recuperarse como vectores.`]
                    : [];
                return {
                    width: (rasterRemainder ?? imported.preview).width,
                    height: (rasterRemainder ?? imported.preview).height,
                    layers,
                    unsupportedLayers: imported.unsupportedElements,
                    unsupportedLayerDetails: unsupportedDetails,
                    format: 'ai',
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.lastLayeredImportError = message;
                console.warn(`No se pudieron reconstruir todas las capas de ${extension.toUpperCase()}:`, error);
                return null;
            }
        }

    private openLayeredImport(file: File, imported: ImportedLayeredDocument, layerCount: number): void {
            const name = documentNameFromFile(file.name) || 'Documento importado';
            const importedLayers = new Map<string, ImportedRasterLayer>();
            const importedPixels = new Map<string, Uint8Array>();
            const convertLayer = (source: ImportedRasterLayer): LayerNode => {
                const id = crypto.randomUUID();
                importedLayers.set(id, source);
                if (source.kind === 'vector' && source.vectorShapes?.length) {
                    importedPixels.set(id, rasterizeVectorShapes(imported.width, imported.height, source.vectorShapes));
                }
                const children = source.children.map(convertLayer);
                const layer: LayerNode = {
                    id,
                    engineId: 0,
                    type: source.kind === 'group' ? 'group' : source.kind === 'vector' ? 'vector' : 'paint',
                    name: source.name,
                    visible: source.visible,
                    locked: source.locked,
                    opacity: source.opacity,
                    blendMode: source.blendMode,
                    ...(source.vectorShapes ? { vectorShapes: [...source.vectorShapes] } : {}),
                    children,
                };
                return layer;
            };
            const unpacked: UnpackedDocument = {
                doc: {
                    id: crypto.randomUUID(),
                    name,
                    width: imported.width,
                    height: imported.height,
                    layers: imported.layers.map(convertLayer),
                },
                pixels: importedPixels,
            };
            this.fileHandle = null;
            this.setDocument(this.documentLifecycle.fromUnpacked(this.engine.module, unpacked));
            this.restoreImportedPixelRegions(importedLayers, imported.width, imported.height);
            this.syncUI();
            this.updateHistoryUI();
            this.scheduleRefresh();
            const vectorShapeCount = imported.format === 'ai' ? countImportedVectorShapes(imported.layers) : 0;
            const importSummary = imported.format === 'ai' && vectorShapeCount > 0
                ? `AI importado con ${vectorShapeCount} trazados vectoriales editables (${imported.width}×${imported.height}).`
                : `${imported.format.toUpperCase()} importado con ${layerCount} capas editables (${imported.width}×${imported.height}).`;
            const unsupported = imported.unsupportedLayers > 0
                ? imported.format === 'ai'
                    ? ` ${imported.unsupportedLayers} elementos PDF no se pudieron convertir en vectores, pero se conservaron visualmente en una capa rasterizada separada.`
                    : ` ${imported.unsupportedLayers} capas o características no pudieron reconstruirse por completo.`
                : '';
            const status = this.q<HTMLElement>('#status');
            status.textContent = `${importSummary}${unsupported}`;
            status.title = imported.unsupportedLayerDetails?.join('\n') ?? '';
        }

    private restoreImportedPixelRegions(
        layers: ReadonlyMap<string, ImportedRasterLayer>,
        documentWidth: number,
        documentHeight: number,
    ): void {
        for (const [layerId, source] of layers) {
            this.restoreImportedLayerPixels(layerId, source, documentWidth, documentHeight);
        }
    }

    private restoreImportedLayerPixels(
        layerId: string,
        source: ImportedRasterLayer,
        documentWidth: number,
        documentHeight: number,
    ): void {
        const layerRegions = this.getImportedLayerRegions(source, documentWidth, documentHeight);
        if (layerRegions.length === 0) {
            this.releaseImportedLayerPixels(source);
            return;
        }
        const node = this.ctl.find(layerId);
        if (!node) throw new Error(`No se encontró la capa importada ${layerId}.`);
        const surface = this.ctl.layerPixels(node);
        if (!surface) throw new Error(`No se pudo crear la superficie de la capa «${node.name}».`);
        this.writeImportedLayerRegions(surface, layerRegions, node.name);
        this.releaseImportedLayerPixels(source);
    }

    private writeImportedLayerRegions(
        surface: NonNullable<ReturnType<DocumentController['layerPixels']>>,
        regions: readonly ImportedPixelRegion[],
        layerName: string,
    ): void {
        for (const region of regions) {
            const success = surface.writeRectFromJS(region.x, region.y, region.width, region.height, region.pixels);
            if (!success) throw new Error(`No se pudieron cargar los píxeles de la capa «${layerName}».`);
            (region as { pixels: Uint8Array }).pixels = new Uint8Array(0);
        }
    }

    private getImportedLayerRegions(
        source: ImportedRasterLayer,
        documentWidth: number,
        documentHeight: number,
    ): readonly ImportedPixelRegion[] {
        if (source.isPlaceholder) return [];
        if (source.pixelRegions?.length) return source.pixelRegions;
        if (!source.pixels) return [];
        const bounds = source.bounds ?? { x: 0, y: 0, width: documentWidth, height: documentHeight };
        return [{ pixels: source.pixels, ...bounds }];
    }

    private releaseImportedLayerPixels(source: ImportedRasterLayer): void {
        const mutable = source as { pixelRegions?: readonly ImportedPixelRegion[]; pixels?: Uint8Array };
        mutable.pixelRegions = undefined;
        mutable.pixels = undefined;
    }

    private async chooseLayerImportMode(fileName: string, layerCount: number, unsupportedLayers: number): Promise<'layers' | 'flatten' | 'cancel'> {
            if (typeof HTMLDialogElement === 'undefined') {
                return window.confirm(`${fileName} contiene ${layerCount} capas. Aceptar: conservar las capas por separado. Cancelar: abrir todo aplanado.`)
                    ? 'layers'
                    : 'flatten';
            }
            return new Promise((resolve) => {
                const dialog = document.createElement('dialog');
                dialog.setAttribute('aria-labelledby', 'nvts-layer-import-title');
                Object.assign(dialog.style, {
                    width: 'min(460px, calc(100vw - 32px))',
                    border: '1px solid var(--panel-border, #555)',
                    borderRadius: '14px',
                    padding: '22px',
                    color: 'var(--text, #eee)',
                    background: 'var(--panel-bg, #242424)',
                    boxShadow: '0 18px 60px #0008',
                });
                const locale = getLocaleController().getLocale();
                const english = locale.startsWith('en');
                const title = document.createElement('h2');
                title.id = 'nvts-layer-import-title';
                title.textContent = english ? 'How would you like to open this file?' : '¿Cómo querés abrir este archivo?';
                title.style.margin = '0 0 10px';
                const description = document.createElement('p');
                description.textContent = english
                    ? `${fileName} contains ${layerCount} recoverable layers. Keep them separate for editing or combine the result into a single layer.`
                    : `${fileName} contiene ${layerCount} capas recuperables. Podés mantenerlas separadas para seguir editándolas o combinar el resultado en una sola capa.`;
                description.style.lineHeight = '1.5';
                const warning = document.createElement('p');
                warning.textContent = unsupportedLayers > 0
                    ? (english ? `Warning: ${unsupportedLayers} layer types or features (such as vector objects, masks, filters or special blend modes) cannot be reproduced exactly. Their layer entries are kept as placeholders or with simplified properties. Choose the flattened option to preserve the source appearance.` : `Aviso: ${unsupportedLayers} tipos de capa o características (como objetos vectoriales, máscaras, filtros o modos de mezcla especiales) no se pueden reproducir exactamente. Sus entradas se conservan como marcadores o con propiedades simplificadas. Elegí la opción aplanada para mantener la apariencia original.`)
                    : (english ? 'Compatible names, order, visibility, opacity and blend modes will be preserved.' : 'Se conservarán los nombres, el orden, la visibilidad, la opacidad y los modos de mezcla compatibles.');
                warning.style.fontSize = '0.9em';
                warning.style.opacity = '0.8';
                const actions = document.createElement('div');
                Object.assign(actions.style, { display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '8px', marginTop: '22px' });
                const makeButton = (label: string, value: 'layers' | 'flatten' | 'cancel', primary = false) => {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.textContent = label;
                    Object.assign(button.style, {
                        border: primary ? '1px solid var(--accent, #d43b3b)' : '1px solid var(--panel-border, #666)',
                        borderRadius: '8px', padding: '9px 13px', cursor: 'pointer',
                        color: 'var(--text, #eee)', background: primary ? 'var(--accent, #d43b3b)' : 'transparent',
                    });
                    button.addEventListener('click', () => finish(value));
                    actions.append(button);
                    return button;
                };
                let settled = false;
                const finish = (value: 'layers' | 'flatten' | 'cancel') => {
                    if (settled) return;
                    settled = true;
                    dialog.close();
                    dialog.remove();
                    resolve(value);
                };
                makeButton(english ? 'Cancel' : 'Cancelar', 'cancel');
                makeButton(english ? 'Open flattened' : 'Abrir aplanado', 'flatten');
                makeButton(english ? 'Keep layers' : 'Conservar capas', 'layers', true).autofocus = true;
                dialog.addEventListener('cancel', (event) => { event.preventDefault(); finish('cancel'); });
                dialog.addEventListener('click', (event) => { if (event.target === dialog) finish('cancel'); });
                dialog.append(title, description, warning, actions);
                document.body.append(dialog);
                dialog.showModal();
            });
        }


    protected commitPointerUpAction(e: PointerEvent | undefined, tool: Tool | null): void {
            if (e && (tool === 'brush' || tool === 'eraser' || tool === 'smudge' || tool === 'liquify')) {
                if (shouldUsePointerUpSample(this.activeStrokePointerType ?? 'mouse')) this.onPointerMove(e, true);
                return;
            }
            if (e && this.shapeStart && tool === 'gradient') { this.commitGradient(this.shapeStart, this.toDoc(e)); return; }
            if (e && this.shapeStart && (tool === 'line' || tool === 'rectangle' || tool === 'ellipse')) {
                this.commitShape(this.shapeStart, this.toDoc(e), tool);
                return;
            }
            if (!e || !this.shapeStart || !isPixelShapeTool(tool)) return;
            if (tool === 'pixel-polyline') this.onPointerMove(e, true);
            this.commitShape(this.shapeStart, this.toDoc(e), tool, this.pixelShapePoints);
        }

    protected fail(e: unknown): void {
            console.error(e);
            alert(e instanceof Error ? e.message : String(e));
        }

    protected q<T extends HTMLElement = HTMLElement>(sel: string): T {
            return this.root.querySelector<T>(sel)!;
        }
}
