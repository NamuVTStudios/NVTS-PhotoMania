import { DocumentObject } from '@nvts/app-object';
// Dueño del documento: árbol de capas + compositor/historial Wasm.
// Las capas filter se representan como nodos transparentes en Wasm y se componen de forma no destructiva en UI.
import type { NvtsEngineModule, Compositor, HistoryManager, TiledLayer } from '@nvts/wasm-bindings';
import { blendModeFromManifest } from '@nvts/wasm-bindings';
import { cloneLayerMasks, cloneLayerStyles, normalizeLayerStyles, cloneVectorShapes, createLayerMask, getLayerMaskLabel, isPixelLayerType, type FilterKind, type LayerMask, type LayerStyles, type LayerType, type VectorShape } from '@nvts/shared';
import type { DocumentState, LayerNode, UnpackedDocument } from './types';
import { CallbackDocumentCommand, type DocumentCommand } from './commands/DocumentCommand';
import type { DocumentChangeEvent, DocumentChangeListener, DocumentChangeKind } from './DocumentEvents';

export { blendModeToManifest } from '@nvts/wasm-bindings';
export type LayerPatch = Partial<Pick<LayerNode,
    'name' | 'visible' | 'locked' | 'opacity' | 'blendMode' | 'layerStyles' | 'fillColor' | 'filterKind' | 'filterStrength' | 'vectorShapes' | 'comicClipBounds' | 'sourceName' | 'sourceLinkId' | 'sourceLastModified' | 'sourceFileSize' | 'textContent' | 'textX' | 'textY' | 'textFontFamily' | 'textFontSize' | 'textColor' | 'textStyle' | 'textAlign' | 'textLineHeight' | 'textLetterSpacing' | 'textStrokeColor' | 'textStrokeWidth' | 'textBackgroundColor'>>;
type HistoryAction = { kind: 'pixels'; label: string } | { kind: 'structure'; command: DocumentCommand };
type LayerSnapshot = { node: LayerNode; parentId: string | null; index: number; pixels: Map<string, Uint8Array>; memoryBytes: number };
type FileLayerSource = { name: string; linkId?: string; lastModified?: number; fileSize?: number };
type LayerTypeDefinition = {
    defaultName: string;
    historyLabel: string;
    createDefaults: () => Partial<LayerNode>;
};

const LAYER_TYPE_DEFINITIONS: Record<LayerType, LayerTypeDefinition> = {
    paint: { defaultName: 'Capa de pintura', historyLabel: 'capa de pintura', createDefaults: () => ({}) },
    filter: { defaultName: 'Capa de filtro', historyLabel: 'capa de filtro', createDefaults: () => ({ filterKind: 'grayscale', filterStrength: 1 }) },
    fill: { defaultName: 'Capa de relleno', historyLabel: 'capa de relleno', createDefaults: () => ({ fillColor: '#ffffff' }) },
    file: { defaultName: 'Capa de archivo', historyLabel: 'capa de archivo', createDefaults: () => ({}) },
    vector: { defaultName: 'Capa vectorial', historyLabel: 'capa vectorial', createDefaults: () => ({ vectorShapes: [] }) },
    text: {
        defaultName: 'Capa de texto',
        historyLabel: 'capa de texto',
        createDefaults: () => ({
            textContent: '', textX: 0, textY: 0, textFontFamily: 'Arial', textFontSize: 64,
            textColor: '#e03030', textStyle: 'normal', textAlign: 'left', textLineHeight: 1.2,
            textLetterSpacing: 0, textStrokeColor: '#000000', textStrokeWidth: 0,
            textBackgroundColor: 'transparent',
        }),
    },
    group: { defaultName: 'Grupo', historyLabel: 'grupo', createDefaults: () => ({}) },
    raster: { defaultName: 'Capa', historyLabel: 'capa de pintura', createDefaults: () => ({}) },
};

const clonePatch = (n: LayerNode): LayerPatch => ({
    name: n.name, visible: n.visible, locked: n.locked, opacity: n.opacity, blendMode: n.blendMode,
    layerStyles: n.layerStyles ? cloneLayerStyles(n.layerStyles) : undefined,
    fillColor: n.fillColor, filterKind: n.filterKind, filterStrength: n.filterStrength,
    vectorShapes: cloneVectorShapes(n.vectorShapes), comicClipBounds: n.comicClipBounds ? { ...n.comicClipBounds } : undefined, sourceName: n.sourceName, sourceLinkId: n.sourceLinkId, sourceLastModified: n.sourceLastModified, sourceFileSize: n.sourceFileSize,
    textContent: n.textContent, textX: n.textX, textY: n.textY, textFontFamily: n.textFontFamily, textFontSize: n.textFontSize, textColor: n.textColor,
    textStyle: n.textStyle, textAlign: n.textAlign, textLineHeight: n.textLineHeight, textLetterSpacing: n.textLetterSpacing, textStrokeColor: n.textStrokeColor, textStrokeWidth: n.textStrokeWidth, textBackgroundColor: n.textBackgroundColor,
});

function getLayerPatchLabel(node: LayerNode, before: LayerPatch, patch: LayerPatch): string {
    if (isRenameOnlyPatch(patch)) return `Renombrar «${before.name}»`;
    if (patch.layerStyles !== undefined) return `Estilos de «${node.name}»`;
    if (changesFilterProperties(patch)) return `Cambiar filtro de «${node.name}»`;
    if (patch.fillColor !== undefined) return `Cambiar relleno de «${node.name}»`;
    return `Propiedades de «${node.name}»`;
}

function isRenameOnlyPatch(patch: LayerPatch): boolean {
    return patch.name !== undefined && Object.keys(patch).length === 1;
}

function changesFilterProperties(patch: LayerPatch): boolean {
    return patch.filterKind !== undefined || patch.filterStrength !== undefined;
}


type LayerAppearanceSnapshot = {
    opacity: number;
    blendMode: LayerNode['blendMode'];
    layerStyles: LayerStyles | undefined;
    masks: LayerMask[];
};

export class DocumentController extends DocumentObject {
    readonly comp: Compositor;
    readonly history: HistoryManager;
    private nextEngineId = 1;
    private readonly nodes = new Map<string, LayerNode>();
    private undoStack: HistoryAction[] = [];
    private redoStack: HistoryAction[] = [];
    private replaying = false;
    private readonly maxHistoryBytes: number;
    private readonly changeListeners = new Set<DocumentChangeListener>();
    private revision = 0;

    private constructor(readonly mod: NvtsEngineModule, readonly doc: DocumentState, historyMB: number) {
        super(doc.id, doc.name);
        this.comp = new mod.Compositor(doc.width, doc.height);
        this.history = new mod.HistoryManager(this.comp, historyMB);
        this.maxHistoryBytes = Math.max(0, historyMB) * 1024 * 1024;
    }

    static create(mod: NvtsEngineModule, width: number, height: number, name = 'Sin título', historyMB = 512) {
        const doc: DocumentState = { id: crypto.randomUUID(), name, width, height, layers: [] };
        const controller = new DocumentController(mod, doc, historyMB);
        controller.initialize();
        return controller;
    }

    static fromUnpacked(mod: NvtsEngineModule, u: UnpackedDocument, historyMB = 512) {
        const ctl = new DocumentController(mod, { ...u.doc, layers: [] }, historyMB);
        for (const layer of u.doc.layers) ctl.adopt(layer, null, u.pixels);
        ctl.undoStack = []; ctl.redoStack = [];
        ctl.initialize();
        return ctl;
    }

    find(id: string): LayerNode | undefined { return this.nodes.get(id); }

    /** Subscribe to document changes without coupling the model to UI components. */
    subscribe(listener: DocumentChangeListener): () => void {
        this.changeListeners.add(listener);
        return () => this.changeListeners.delete(listener);
    }

    private publishChange(kind: DocumentChangeKind, label: string): void {
        this.revision += 1;
        const event: DocumentChangeEvent = { kind, label, documentId: this.doc.id, revision: this.revision };
        for (const listener of this.changeListeners) this.notifyListener(listener, event);
    }
    isEffectivelyLocked(id: string): boolean {
        let node = this.nodes.get(id);
        let locked = false;
        while (node) {
            locked = locked || node.locked;
            node = this.parentOf(node) ?? undefined;
        }
        return locked;
    }
    isEffectivelyVisible(id: string): boolean {
        let node = this.nodes.get(id);
        if (!node) return false;
        let visible = true;
        while (node) {
            visible = visible && node.visible;
            node = this.parentOf(node) ?? undefined;
        }
        return visible;
    }
    layerPixels(node: LayerNode): TiledLayer | null { return this.comp.layer(node.engineId); }

    readPixels(node: LayerNode): Uint8Array | null {
        if (!isPixelLayerType(node.type)) return null;
        const l = this.layerPixels(node);
        if (!l || l.allocatedTiles() === 0) return null;
        const { width, height } = this.doc;
        const out = new Uint8Array(width * height * 4);
        return l.readRectToJS(0, 0, width, height, out) ? out : null;
    }

    private notifyListener(listener: DocumentChangeListener, event: DocumentChangeEvent): void {
        try { listener(event); }
        catch (error) { console.error('Document change observer failed.', error); }
    }

    /** Copia píxeles de una región, útil para componer por tiles. */
    readLayerRect(node: LayerNode, x: number, y: number, width: number, height: number, target: Uint8Array): boolean {
        if (!isPixelLayerType(node.type)) { target.fill(0); return false; }
        const layer = this.layerPixels(node);
        if (!layer) { target.fill(0); return false; }
        return layer.readRectToJS(x, y, width, height, target);
    }

    // ── Crear capas ──
    addRaster(name = 'Capa', parentId?: string, index = -1): LayerNode { return this.addLayer('paint', name, parentId, index); }

    addLayer(type: LayerType, name?: string, parentId?: string, index = -1, extras: Partial<LayerNode> = {}): LayerNode {
        if (type === 'group') return this.addGroup(name ?? LAYER_TYPE_DEFINITIONS.group.defaultName, parentId, index);
        const defaults = LAYER_TYPE_DEFINITIONS[type].createDefaults();
        Object.assign(defaults, extras);
        const label = name ?? LAYER_TYPE_DEFINITIONS[type].defaultName;
        const node = this.add(type, label, parentId, index, defaults);
        if (type === 'fill') this.fillLayerPixelsRaw(node, node.fillColor ?? '#ffffff');
        if (!this.replaying) {
            const snapshot = this.createLayerSnapshot(node);
            this.recordStructure(`Crear ${this.typeLabel(type)} «${label}»`, () => this.removeRaw(node.id), () => this.restoreRaw(snapshot), snapshot.memoryBytes);
        }
        return node;
    }

    /** Inserts a new layer directly above the selected layer in the layer-panel order. */
    addLayerAbove(type: LayerType, name: string | undefined, referenceLayerId?: string, extras: Partial<LayerNode> = {}): LayerNode {
        const position = this.getLayerInsertionPointAbove(referenceLayerId);
        return this.addLayer(type, name, position.parentId, position.index, extras);
    }

    addFileLayer(
        name: string, pixels: Uint8Array, sourceName: string, sourceLinkId?: string,
        sourceLastModified?: number, sourceFileSize?: number, referenceLayerId?: string,
    ): LayerNode {
        const position = this.getLayerInsertionPointAbove(referenceLayerId);
        const node = this.add('file', name, position.parentId, position.index, { sourceName, sourceLinkId, sourceLastModified, sourceFileSize });
        const surface = this.layerPixels(node);
        if (!surface || !surface.loadFromRGBA(pixels)) {
            this.removeRaw(node.id);
            throw new Error('No se pudo cargar la imagen en la capa de archivo.');
        }
        const snapshot = this.createLayerSnapshot(node);
        if (!this.replaying) this.recordStructure(`Crear capa de archivo «${name}»`, () => this.removeRaw(node.id), () => this.restoreRaw(snapshot), snapshot.memoryBytes);
        return node;
    }

    addGroup(name = 'Grupo', parentId?: string, index = -1): LayerNode {
        const node = this.add('group', name, parentId, index);
        if (!this.replaying) {
            const snapshot = this.createLayerSnapshot(node);
            this.recordStructure(`Crear grupo «${name}»`, () => this.removeRaw(node.id), () => this.restoreRaw(snapshot), snapshot.memoryBytes);
        }
        return node;
    }

    /** Agrupa la capa seleccionada dentro de un grupo nuevo como una única acción de historial. */
    groupLayer(id: string, name = 'Grupo'): LayerNode | null {
        const node = this.nodes.get(id);
        if (!node || node.type === 'group') return null;
        const parentId = this.parentOf(node)?.id ?? undefined;
        const originalIndex = this.siblingsOf(node).indexOf(node);
        if (originalIndex < 0) return null;
        const previousReplayState = this.replaying;
        let group: LayerNode | null = null;
        let moved = false;
        this.replaying = true;
        try {
            group = this.add('group', name, parentId, originalIndex);
            moved = this.moveToParentRaw(id, group.id, 0);
        } finally {
            this.replaying = previousReplayState;
        }
        if (!group) return null;
        if (!moved) {
            this.removeRaw(group.id);
            return null;
        }
        const snapshot = this.createLayerSnapshot(group);
        if (!this.replaying) {
            this.recordStructure(
                `Agrupar «${node.name}»`,
                () => {
                    this.moveToParentRaw(id, parentId ?? null, originalIndex);
                    this.removeRaw(group!.id);
                },
                () => this.restoreGroupedLayer(snapshot, id),
                snapshot.memoryBytes,
            );
        }
        return group;
    }

    /** Sustituye la imagen incrustada de una capa de archivo como una sola acción de historial. */
    replaceFileLayerContent(
        id: string,
        pixels: Uint8Array,
        sourceName: string,
        sourceLinkId?: string,
        sourceLastModified?: number,
        sourceFileSize?: number,
    ): boolean {
        const node = this.nodes.get(id);
        if (!this.isValidFileLayerReplacement(node, pixels)) return false;
        const before = this.captureFileLayerState(node);
        const after = this.createFileLayerState(pixels, sourceName, sourceLinkId, sourceLastModified, sourceFileSize);
        if (this.fileLayerStatesMatch(before, after)) return true;
        this.applyFileLayerState(id, after);
        if (!this.replaying) this.recordFileLayerReplacement(id, node.name, before, after);
        return true;
    }

    private isValidFileLayerReplacement(node: LayerNode | undefined, pixels: Uint8Array): node is LayerNode {
        return !!node && node.type === 'file' && pixels.byteLength === this.doc.width * this.doc.height * 4;
    }

    private captureFileLayerState(node: LayerNode): { pixels: Uint8Array; source: FileLayerSource } {
        const size = this.doc.width * this.doc.height * 4;
        return {
            pixels: this.readPixels(node) ?? new Uint8Array(size),
            source: {
                name: node.sourceName ?? node.name,
                linkId: node.sourceLinkId,
                lastModified: node.sourceLastModified,
                fileSize: node.sourceFileSize,
            },
        };
    }

    private createFileLayerState(
        pixels: Uint8Array,
        name: string,
        linkId?: string,
        lastModified?: number,
        fileSize?: number,
    ): { pixels: Uint8Array; source: FileLayerSource } {
        return { pixels: new Uint8Array(pixels), source: { name, linkId, lastModified, fileSize } };
    }

    private fileLayerStatesMatch(
        first: { pixels: Uint8Array; source: FileLayerSource },
        second: { pixels: Uint8Array; source: FileLayerSource },
    ): boolean {
        return this.pixelBuffersMatch(first.pixels, second.pixels) && this.fileLayerSourcesMatch(first.source, second.source);
    }

    private pixelBuffersMatch(first: Uint8Array, second: Uint8Array): boolean {
        if (first.byteLength !== second.byteLength) return false;
        return first.every((value, index) => value === second[index]);
    }

    private fileLayerSourcesMatch(first: FileLayerSource, second: FileLayerSource): boolean {
        return first.name === second.name
            && first.linkId === second.linkId
            && first.lastModified === second.lastModified
            && first.fileSize === second.fileSize;
    }

    private applyFileLayerState(id: string, state: { pixels: Uint8Array; source: FileLayerSource }): void {
        const current = this.nodes.get(id);
        if (!current || current.type !== 'file') return;
        current.sourceName = state.source.name;
        current.sourceLinkId = state.source.linkId;
        current.sourceLastModified = state.source.lastModified;
        current.sourceFileSize = state.source.fileSize;
        this.layerPixels(current)?.loadFromRGBA(state.pixels);
        this.comp.invalidateAll();
    }

    private recordFileLayerReplacement(
        id: string,
        layerName: string,
        before: { pixels: Uint8Array; source: FileLayerSource },
        after: { pixels: Uint8Array; source: FileLayerSource },
    ): void {
        this.recordStructure(
            `Actualizar imagen vinculada de «${layerName}»`,
            () => this.applyFileLayerState(id, before),
            () => this.applyFileLayerState(id, after),
            before.pixels.byteLength + after.pixels.byteLength,
        );
    }

    duplicateLayer(id: string): LayerNode | null {
        const original = this.nodes.get(id);
        if (!original) return null;
        const clone = this.cloneNodeWithNewIds(original);
        const pixels = new Map<string, Uint8Array>();
        this.copyLayerPixelData(original, clone, pixels);
        const seed = this.createDuplicateSnapshot(original, clone, pixels);
        this.restoreRaw(seed);
        const duplicated = this.nodes.get(clone.id)!;
        this.recordDuplicateHistory(original, duplicated);
        return duplicated;
    }

    private copyLayerPixelData(source: LayerNode, target: LayerNode, pixels: Map<string, Uint8Array>): void {
        const sourcePixels = this.readPixels(source);
        if (sourcePixels) pixels.set(target.id, sourcePixels);
        source.children.forEach((child, index) => {
            const clonedChild = target.children[index];
            if (clonedChild) this.copyLayerPixelData(child, clonedChild, pixels);
        });
    }

    private createDuplicateSnapshot(original: LayerNode, clone: LayerNode, pixels: Map<string, Uint8Array>): LayerSnapshot {
        const parent = this.parentOf(original);
        const siblings = this.siblingsOf(original);
        return {
            node: clone,
            parentId: parent?.id ?? null,
            index: siblings.indexOf(original) + 1,
            pixels,
            memoryBytes: this.snapshotMemoryBytes(clone, pixels),
        };
    }

    private recordDuplicateHistory(original: LayerNode, duplicated: LayerNode): void {
        if (this.replaying) return;
        // El historial de píxeles del motor Wasm referencia los IDs que realmente se asignaron.
        const stableSnapshot = this.createLayerSnapshot(duplicated);
        this.recordStructure(
            `Duplicar «${original.name}»`,
            () => this.removeRaw(duplicated.id),
            () => this.restoreRaw(stableSnapshot),
            stableSnapshot.memoryBytes,
        );
    }

    /** Devuelve el motivo por el que una capa no se puede eliminar, o null si se permite. */
    getLayerDeletionBlockReason(id: string): string | null {
        const node = this.nodes.get(id);
        if (!node) return 'La capa seleccionada ya no existe.';
        if (this.isEffectivelyLocked(id)) {
            return 'No se puede eliminar una capa bloqueada. Desbloqueá la capa y su grupo, si corresponde.';
        }
        if (this.hasLockedDescendant(node)) {
            return 'No se puede eliminar este grupo porque contiene capas bloqueadas. Desbloquealas primero.';
        }
        if (this.wouldRemoveLastLayer(node)) return 'El documento debe conservar al menos una capa.';
        return null;
    }

    private hasLockedDescendant(node: LayerNode): boolean {
        return node.children.some((child) => child.locked || this.hasLockedDescendant(child));
    }

    private wouldRemoveLastLayer(node: LayerNode): boolean {
        return this.nodes.size - this.countSubtreeNodes(node) < 1;
    }

    private countSubtreeNodes(node: LayerNode): number {
        return 1 + node.children.reduce((total, child) => total + this.countSubtreeNodes(child), 0);
    }

    removeLayer(id: string): boolean {
        // La regla vive en el controlador para proteger la operación desde todos los accesos
        // (botón del panel, menú contextual y futuras acciones/plugins), no solo desde la UI.
        if (this.getLayerDeletionBlockReason(id)) return false;
        const node = this.nodes.get(id);
        if (!node) return false;
        const snapshot = this.createLayerSnapshot(node);
        if (!this.removeRaw(id)) return false;
        if (!this.replaying) this.recordStructure(`Eliminar «${node.name}»`, () => this.restoreRaw(snapshot), () => this.removeRaw(id), snapshot.memoryBytes);
        return true;
    }

    moveLayer(id: string, delta: number): boolean {
        const node = this.nodes.get(id);
        if (!node) return false;
        const siblings = this.siblingsOf(node), from = siblings.indexOf(node);
        const to = Math.max(0, Math.min(siblings.length - 1, from + delta));
        if (to === from || !this.moveRaw(id, to)) return false;
        if (!this.replaying) this.recordStructure(`Reordenar «${node.name}»`, () => this.moveRaw(id, from), () => this.moveRaw(id, to));
        return true;
    }

    /** Mueve una capa entre la raíz y grupos; el cambio forma parte del historial común. */
    moveLayerToParent(id: string, parentId: string | null, index = -1): boolean {
        const node = this.nodes.get(id);
        if (!node) return false;
        const oldParent = this.parentOf(node);
        const oldParentId = oldParent?.id ?? null;
        const oldIndex = this.siblingsOf(node).indexOf(node);
        const newParent = parentId ? this.nodes.get(parentId) : null;
        if (parentId && (!newParent || newParent.type !== 'group')) return false;
        if (newParent === node || (newParent && this.containsNode(node, newParent))) return false;
        const destination = newParent ? newParent.children : this.doc.layers;
        const requestedIndex = index < 0 ? destination.length : Math.max(0, Math.min(index, destination.length));
        if (oldParentId === parentId) {
            return this.moveWithinParent(id, node, destination.length, oldIndex, requestedIndex);
        }
        if (!this.moveToParentRaw(id, parentId, requestedIndex)) return false;
        if (!this.replaying) this.recordStructure(
            this.getMoveLayerLabel(node, newParent),
            () => this.moveToParentRaw(id, oldParentId, oldIndex),
            () => this.moveToParentRaw(id, parentId, requestedIndex),
        );
        return true;
    }


    /** Mueve una capa respecto de otra sin que la UI tenga que conocer el árbol interno. */
    moveLayerRelative(sourceId: string, targetId: string, position: 'before' | 'after' | 'inside'): boolean {
        const source = this.nodes.get(sourceId);
        const target = this.nodes.get(targetId);
        if (!source || !target || sourceId === targetId) return false;
        if (position === 'inside') {
            if (target.type !== 'group') return false;
            return this.moveLayerToParent(sourceId, target.id, target.children.length);
        }
        const parent = this.parentOf(target);
        const siblings = parent ? parent.children : this.doc.layers;
        const targetIndex = siblings.indexOf(target);
        if (targetIndex < 0) return false;
        const destinationIndex = position === 'before' ? targetIndex + 1 : targetIndex;
        return this.moveLayerToParent(sourceId, parent?.id ?? null, destinationIndex);
    }

    private getMoveLayerLabel(node: LayerNode, parent: LayerNode | null | undefined): string {
        if (!parent) return `Mover «${node.name}» a la raíz`;
        return `Mover «${node.name}» al grupo «${parent.name}»`;
    }

    private moveWithinParent(
        id: string,
        node: LayerNode,
        siblingCount: number,
        oldIndex: number,
        requestedIndex: number,
    ): boolean {
        const bounded = Math.max(0, Math.min(siblingCount - 1, requestedIndex));
        if (bounded === oldIndex || !this.moveRaw(id, bounded)) return false;
        if (!this.replaying) this.recordStructure(`Mover «${node.name}»`, () => this.moveRaw(id, oldIndex), () => this.moveRaw(id, bounded));
        return true;
    }

    setProps(id: string, patch: LayerPatch, recordHistory = true): boolean {
        const node = this.nodes.get(id);
        if (!node) return false;
        const before = clonePatch(node);
        this.applyPatchRaw(id, patch);
        const after = clonePatch(node);
        if (recordHistory && !this.replaying && JSON.stringify(before) !== JSON.stringify(after)) {
            const label = getLayerPatchLabel(node, before, patch);
            this.recordStructure(label, () => this.applyPatchRaw(id, before), () => this.applyPatchRaw(id, after), this.metadataBytes({ before, after }) + 128, 'properties');
        }
        return true;
    }

    setLayerAppearance(
        id: string,
        appearance: { opacity: number; blendMode: LayerNode['blendMode']; layerStyles: LayerStyles },
    ): boolean {
        const node = this.nodes.get(id);
        if (!node) return false;
        const before = this.captureLayerAppearance(node);
        const after = this.createNextLayerAppearance(node, appearance);
        if (JSON.stringify(before) === JSON.stringify(after)) return true;
        this.applyLayerAppearanceRaw(id, after);
        this.recordStructure(
            `Aplicar apariencia a «${node.name}»`,
            () => this.applyLayerAppearanceRaw(id, before),
            () => this.applyLayerAppearanceRaw(id, after),
            this.metadataBytes({ before, after }) + 128,
            'properties',
        );
        return true;
    }

    private captureLayerAppearance(node: LayerNode): LayerAppearanceSnapshot {
        return {
            opacity: node.opacity,
            blendMode: node.blendMode,
            layerStyles: node.layerStyles ? cloneLayerStyles(node.layerStyles) : undefined,
            masks: cloneLayerMasks(node.masks),
        };
    }

    private createNextLayerAppearance(
        node: LayerNode,
        appearance: { opacity: number; blendMode: LayerNode['blendMode']; layerStyles: LayerStyles },
    ): LayerAppearanceSnapshot {
        const current = this.captureLayerAppearance(node);
        if (node.type === 'filter') return { ...current, opacity: appearance.opacity, blendMode: appearance.blendMode };
        const styles = normalizeLayerStyles(appearance.layerStyles) ?? cloneLayerStyles(appearance.layerStyles);
        const existing = current.masks.find((mask) => mask.type === 'styles');
        const styleMask: LayerMask = existing?.type === 'styles'
            ? { ...existing, enabled: true, styles: cloneLayerStyles(styles) }
            : { id: crypto.randomUUID(), type: 'styles', enabled: true, styles: cloneLayerStyles(styles) };
        const masks = existing
            ? current.masks.filter((mask) => mask.type !== 'styles' || mask.id === existing.id).map((mask) => mask.id === existing.id ? styleMask : mask)
            : [...current.masks, styleMask];
        return { opacity: appearance.opacity, blendMode: appearance.blendMode, layerStyles: undefined, masks };
    }

    private applyLayerAppearanceRaw(id: string, snapshot: LayerAppearanceSnapshot): void {
        const node = this.nodes.get(id);
        if (!node) return;
        this.applyPatchRaw(id, { opacity: snapshot.opacity, blendMode: snapshot.blendMode, layerStyles: snapshot.layerStyles });
        node.masks = cloneLayerMasks(snapshot.masks);
        this.comp.invalidateAll();
    }

    addMask(id: string, type: LayerMask['type']): LayerMask | null {
        const node = this.nodes.get(id);
        if (!node || !isPixelLayerType(node.type)) return null;
        const mask = createLayerMask(type, crypto.randomUUID());
        const before = cloneLayerMasks(node.masks);
        const after = [...before, mask];
        this.applyMasksRaw(id, after);
        this.recordMaskChange(id, `Añadir máscara de ${getLayerMaskLabel(type)}`, before, after);
        return cloneLayerMasks([mask])[0];
    }

    updateMask(id: string, maskId: string, update: (mask: LayerMask) => LayerMask): boolean {
        const node = this.nodes.get(id);
        const current = node?.masks?.find((mask) => mask.id === maskId);
        if (!node || !current) return false;
        const before = cloneLayerMasks(node.masks);
        const after = before.map((mask) => mask.id === maskId ? update(cloneLayerMasks([mask])[0]) : mask);
        const updated = after.find((mask) => mask.id === maskId);
        if (!updated || updated.id !== current.id || updated.type !== current.type) return false;
        if (JSON.stringify(before) === JSON.stringify(after)) return true;
        this.applyMasksRaw(id, after);
        this.recordMaskChange(id, `Editar máscara de ${getLayerMaskLabel(current.type)}`, before, after);
        return true;
    }

    replaceLayerMasks(id: string, masks: readonly LayerMask[], label = 'Aplicar cambios de máscaras de capa'): boolean {
        const node = this.nodes.get(id);
        if (!node) return false;
        const before = cloneLayerMasks(node.masks);
        const after = cloneLayerMasks(masks);
        if (JSON.stringify(before) === JSON.stringify(after)) return true;
        this.applyMasksRaw(id, after);
        this.recordMaskChange(id, label, before, after);
        return true;
    }

    /** Commits mask and property changes as one undoable document transaction. */
    replaceLayerMasksAndProps(
        id: string,
        masks: readonly LayerMask[],
        patch: LayerPatch,
        label = 'Aplicar cambios no destructivos de capa',
    ): boolean {
        const node = this.nodes.get(id);
        if (!node) return false;
        const beforeProps = clonePatch(node);
        const beforeMasks = cloneLayerMasks(node.masks);
        const afterProps: LayerPatch = { ...beforeProps, ...patch };
        const afterMasks = cloneLayerMasks(masks);
        const hasChanges = JSON.stringify(beforeProps) !== JSON.stringify(afterProps)
            || JSON.stringify(beforeMasks) !== JSON.stringify(afterMasks);
        if (!hasChanges) return true;
        const applyState = (props: LayerPatch, nextMasks: readonly LayerMask[]) => {
            this.applyPatchRaw(id, props);
            this.applyMasksRaw(id, [...nextMasks]);
        };
        applyState(afterProps, afterMasks);
        this.recordStructure(
            label,
            () => applyState(beforeProps, beforeMasks),
            () => applyState(afterProps, afterMasks),
            this.metadataBytes({ beforeProps, afterProps, beforeMasks, afterMasks }) + 128,
        );
        return true;
    }

    removeMask(id: string, maskId: string): boolean {
        const node = this.nodes.get(id);
        if (!node?.masks?.some((mask) => mask.id === maskId)) return false;
        const before = cloneLayerMasks(node.masks);
        const after = before.filter((mask) => mask.id !== maskId);
        this.applyMasksRaw(id, after);
        this.recordMaskChange(id, 'Eliminar máscara', before, after);
        return true;
    }

    /** Restablece los datos de una máscara sin eliminar su identidad ni su estado de activación. */
    clearMaskContent(id: string, maskId: string): boolean {
        const node = this.nodes.get(id);
        const current = node?.masks?.find((mask) => mask.id === maskId);
        if (!node || !current) return false;
        const empty = createLayerMask(current.type, current.id);
        empty.enabled = current.enabled;
        if (empty.type === 'filter') empty.filters = [];
        const next = cloneLayerMasks(node.masks).map((mask) => mask.id === maskId ? empty : mask);
        return this.replaceLayerMasks(id, next, `Borrar contenido de máscara de ${getLayerMaskLabel(current.type)}`);
    }

    /** Reubica una máscara entre capas y conserva la operación en el historial como un único cambio. */
    moveMaskRelative(
        sourceLayerId: string,
        maskId: string,
        targetLayerId: string,
        targetMaskId: string | null,
        position: 'before' | 'after' | 'inside',
    ): boolean {
        const source = this.nodes.get(sourceLayerId);
        const target = this.nodes.get(targetLayerId);
        const sourceMask = source?.masks?.find((mask) => mask.id === maskId);
        if (!source || !target || !sourceMask || !isPixelLayerType(target.type)) return false;
        const beforeSource = cloneLayerMasks(source.masks);
        const beforeTarget = sourceLayerId === targetLayerId ? beforeSource : cloneLayerMasks(target.masks);
        const sourceWithoutMask = beforeSource.filter((mask) => mask.id !== maskId);
        const targetList = sourceLayerId === targetLayerId ? sourceWithoutMask : beforeTarget;
        const targetIndex = targetMaskId ? targetList.findIndex((mask) => mask.id === targetMaskId) : targetList.length;
        if (targetMaskId && targetIndex < 0) return false;
        const insertAt = position === 'before' ? targetIndex : position === 'after' ? targetIndex + 1 : targetList.length;
        const afterTarget = [...targetList.slice(0, insertAt), sourceMask, ...targetList.slice(insertAt)];
        const afterSource = sourceLayerId === targetLayerId ? afterTarget : sourceWithoutMask;
        if (JSON.stringify(beforeSource) === JSON.stringify(afterSource)
            && JSON.stringify(beforeTarget) === JSON.stringify(afterTarget)) return true;
        const apply = (sourceMasks: LayerMask[], targetMasks: LayerMask[]) => {
            this.applyMasksRaw(sourceLayerId, sourceMasks);
            if (sourceLayerId !== targetLayerId) this.applyMasksRaw(targetLayerId, targetMasks);
        };
        apply(afterSource, afterTarget);
        this.recordStructure(
            `Mover máscara de «${source.name}» a «${target.name}»`,
            () => apply(beforeSource, beforeTarget),
            () => apply(afterSource, afterTarget),
            this.metadataBytes([beforeSource, beforeTarget, afterSource, afterTarget]),
        );
        return true;
    }

    private applyMasksRaw(id: string, masks: LayerMask[]): void {
        const node = this.nodes.get(id);
        if (!node) return;
        node.masks = cloneLayerMasks(masks);
        this.comp.invalidateAll();
    }

    private recordMaskChange(id: string, label: string, before: LayerMask[], after: LayerMask[]): void {
        if (this.replaying) return;
        const bytes = this.metadataBytes([before, after]);
        this.recordStructure(label, () => this.applyMasksRaw(id, before), () => this.applyMasksRaw(id, after), bytes);
    }

    /** Actualiza objetos vectoriales y su rasterización como UNA acción de historial. */
    replaceVectorContent(id: string, shapes: VectorShape[], rasterPixels: Uint8Array): boolean {
        const node = this.nodes.get(id);
        if (!node || node.type !== 'vector') return false;
        const oldShapes = cloneVectorShapes(node.vectorShapes);
        const oldPixels = this.readPixels(node) ?? new Uint8Array(this.doc.width * this.doc.height * 4);
        const nextShapes = cloneVectorShapes(shapes);
        const nextPixels = new Uint8Array(rasterPixels);
        const apply = (whichShapes: VectorShape[], whichPixels: Uint8Array) => {
            node.vectorShapes = cloneVectorShapes(whichShapes);
            const layer = this.layerPixels(node);
            if (layer) layer.loadFromRGBA(whichPixels);
            this.comp.invalidateAll();
        };
        apply(nextShapes, nextPixels);
        if (!this.replaying) this.recordStructure(`Editar vectores de «${node.name}»`, () => apply(oldShapes, oldPixels), () => apply(nextShapes, nextPixels), oldPixels.byteLength + nextPixels.byteLength + this.metadataBytes([oldShapes, nextShapes]));
        return true;
    }

    /** Actualiza el contenido editable y la caché RGBA de una capa de texto como una sola acción. */
    replaceTextContent(id: string, patch: Pick<LayerNode, 'textContent' | 'textX' | 'textY' | 'textFontFamily' | 'textFontSize' | 'textColor' | 'textStyle' | 'textAlign' | 'textLineHeight' | 'textLetterSpacing' | 'textStrokeColor' | 'textStrokeWidth' | 'textBackgroundColor'>, rasterPixels: Uint8Array): boolean {
        const node = this.nodes.get(id);
        if (!node || node.type !== 'text' || rasterPixels.byteLength !== this.doc.width * this.doc.height * 4) return false;
        const oldProps = clonePatch(node);
        const oldPixels = this.readPixels(node) ?? new Uint8Array(this.doc.width * this.doc.height * 4);
        const newProps: LayerPatch = { ...patch };
        const nextPixels = new Uint8Array(rasterPixels);
        const apply = (props: LayerPatch, pixels: Uint8Array) => {
            Object.assign(node, props);
            this.layerPixels(node)?.loadFromRGBA(pixels);
            this.comp.invalidateAll();
        };
        if (JSON.stringify(oldProps) === JSON.stringify({ ...oldProps, ...newProps }) && oldPixels.every((value, index) => value === nextPixels[index])) return true;
        apply(newProps, nextPixels);
        if (!this.replaying) this.recordStructure(`Editar texto de «${node.name}»`, () => apply(oldProps, oldPixels), () => apply(newProps, nextPixels), oldPixels.byteLength + nextPixels.byteLength + this.metadataBytes([oldProps, newProps]));
        return true;
    }

    /** Vacía el contenido de una capa con una única acción de historial, sin quitar la capa. */
    clearLayerContent(id: string): boolean {
        const node = this.nodes.get(id);
        if (!node || !isPixelLayerType(node.type)) return false;
        const surface = this.layerPixels(node);
        if (!surface) return false;
        const beforePatch = clonePatch(node);
        const afterPatch: LayerPatch = {
            ...(node.type === 'vector' ? { vectorShapes: [] } : {}),
            ...(node.type === 'text' ? { textContent: '' } : {}),
        };
        const beforePixels = this.readPixels(node) ?? new Uint8Array(this.doc.width * this.doc.height * 4);
        const afterPixels = new Uint8Array(this.doc.width * this.doc.height * 4);
        if (beforePixels.every((value) => value === 0)
            && (node.type !== 'vector' || (node.vectorShapes?.length ?? 0) === 0)
            && (node.type !== 'text' || !node.textContent)) return true;
        const apply = (patch: LayerPatch, pixels: Uint8Array) => {
            this.applyPatchRaw(id, patch);
            this.layerPixels(node)?.loadFromRGBA(pixels);
            this.comp.invalidateAll();
        };
        apply(afterPatch, afterPixels);
        this.recordStructure(
            `Borrar contenido de «${node.name}»`,
            () => apply(beforePatch, beforePixels),
            () => apply(afterPatch, afterPixels),
            beforePixels.byteLength + afterPixels.byteLength + this.metadataBytes([beforePatch, afterPatch]),
        );
        return true;
    }

    get canUndo(): boolean { this.syncPixelHistory(); return this.undoStack.length > 0; }
    get canRedo(): boolean { this.syncPixelHistory(); return this.redoStack.length > 0; }
    get undoLabel(): string {
        this.syncPixelHistory();
        const action = this.undoStack.at(-1);
        return action?.kind === 'pixels' ? action.label : action?.command.label ?? '';
    }
    get redoLabel(): string {
        this.syncPixelHistory();
        const action = this.redoStack.at(-1);
        return action?.kind === 'pixels' ? action.label : action?.command.label ?? '';
    }
    get historyEntries(): Array<{ label: string; current: boolean }> {
        this.syncPixelHistory();
        return [...this.undoStack].reverse().map((action, i) => ({ label: action.kind === 'pixels' ? action.label : action.command.label, current: i === 0 }));
    }
    get historyMemoryBytes(): number {
        this.syncPixelHistory();
        return this.history.memoryBytes() + this.countStructureHistoryBytes();
    }
    recordPixelAction(label: string): void {
        if (this.replaying) return;
        this.redoStack = [];
        this.undoStack.push({ kind: 'pixels', label });
        this.trimStructureHistory();
        this.publishChange('pixels', label);
    }

    undo(): 'pixels' | 'structure' | null {
        return this.undoNextAction();
    }

    private undoNextAction(): 'pixels' | 'structure' | null {
        this.syncPixelHistory();
        const action = this.undoStack.pop();
        if (!action) return null;
        const outcome = this.applyUndoAction(action);
        if (outcome === 'skip') return this.undoNextAction();
        if (outcome === null) return null;
        this.redoStack.push(action);
        this.publishChange(action.kind === 'pixels' ? 'pixels' : 'history', action.kind === 'pixels' ? action.label : action.command.label);
        this.syncPixelHistory();
        return action.kind;
    }

    private applyUndoAction(action: HistoryAction): 'ready' | 'skip' | null {
        if (action.kind !== 'pixels') {
            this.runStructuralUndo(action);
            return 'ready';
        }
        if (this.history.undo()) return 'ready';
        if (this.history.undoCount() === 0) return 'skip';
        this.undoStack.push(action);
        return null;
    }

    private runStructuralUndo(action: Extract<HistoryAction, { kind: 'structure' }>): void {
        this.replaying = true;
        try { action.command.undo(); } finally { this.replaying = false; }
        this.comp.invalidateAll();
    }

    redo(): 'pixels' | 'structure' | null {
        return this.redoNextAction();
    }

    private redoNextAction(): 'pixels' | 'structure' | null {
        this.syncPixelHistory();
        const action = this.redoStack.pop();
        if (!action) return null;
        const outcome = this.applyRedoAction(action);
        if (outcome === 'skip') return this.redoNextAction();
        if (outcome === null) return null;
        this.undoStack.push(action);
        this.publishChange(action.kind === 'pixels' ? 'pixels' : 'history', action.kind === 'pixels' ? action.label : action.command.label);
        this.syncPixelHistory();
        return action.kind;
    }

    private applyRedoAction(action: HistoryAction): 'ready' | 'skip' | null {
        if (action.kind !== 'pixels') {
            this.runStructuralRedo(action);
            return 'ready';
        }
        if (this.history.redo()) return 'ready';
        if (this.history.redoCount() === 0) return 'skip';
        this.redoStack.push(action);
        return null;
    }

    private runStructuralRedo(action: Extract<HistoryAction, { kind: 'structure' }>): void {
        this.replaying = true;
        try { action.command.redo(); } finally { this.replaying = false; }
        this.comp.invalidateAll();
    }
    clearHistory(): void { this.history.clear(); this.undoStack = []; this.redoStack = []; }
    protected override onDispose(): void {
        this.history.delete();
        this.comp.delete();
        this.nodes.clear();
        this.changeListeners.clear();
    }

    // ── Internos ──
    private typeLabel(type: LayerType): string {
        return LAYER_TYPE_DEFINITIONS[type].historyLabel;
    }
    private recordStructure(
        label: string,
        undo: () => void,
        redo: () => void,
        memoryBytes = this.metadataBytes(label) + 128,
        changeKind: DocumentChangeKind = 'structure',
    ): void {
        if (this.replaying) return;
        this.discardPixelRedo();
        this.redoStack = [];
        const command = new CallbackDocumentCommand(label, undo, redo, Math.max(0, memoryBytes));
        this.undoStack.push({ kind: 'structure', command });
        this.trimStructureHistory();
        this.publishChange(changeKind, label);
    }

    private metadataBytes(value: unknown): number {
        return new TextEncoder().encode(JSON.stringify(value)).byteLength;
    }

    private snapshotMemoryBytes(node: LayerNode, pixels: Map<string, Uint8Array>): number {
        let bytes = this.metadataBytes(node) + 128;
        for (const data of pixels.values()) bytes += data.byteLength;
        return bytes;
    }

    private countPixelActions(stack: HistoryAction[]): number {
        return stack.reduce((count, action) => count + Number(action.kind === 'pixels'), 0);
    }

    private removeOldestPixelAction(stack: HistoryAction[], fromEnd: boolean): void {
        let index = fromEnd ? stack.length - 1 : 0;
        const step = fromEnd ? -1 : 1;
        while (index >= 0 && index < stack.length && stack[index].kind !== 'pixels') index += step;
        if (index >= 0 && index < stack.length) stack.splice(index, 1);
    }

    private removePixelActions(stack: HistoryAction[]): void {
        for (let index = stack.length - 1; index >= 0; index--) this.removePixelActionAtIndex(stack, index);
    }

    private removePixelActionAtIndex(stack: HistoryAction[], index: number): void {
        if (stack[index].kind !== 'pixels') return;
        stack.splice(index, 1);
    }

    private clearPixelHistory(): void {
        this.history.clear();
        this.removePixelActions(this.undoStack);
        this.removePixelActions(this.redoStack);
    }

    private discardPixelRedo(): void {
        const history = this.history as HistoryManager & { discardRedo?: () => void };
        if (typeof history.discardRedo === 'function') {
            history.discardRedo();
            return;
        }
        this.clearPixelHistory();
    }

    private discardOldestPixelHistory(undo: boolean): boolean {
        const history = this.history as HistoryManager & {
            discardOldestUndo?: () => boolean;
            discardOldestRedo?: () => boolean;
        };
        const discard = undo ? history.discardOldestUndo : history.discardOldestRedo;
        if (typeof discard === 'function' && discard.call(history)) return true;
        this.clearPixelHistory();
        return false;
    }

    private syncPixelHistory(): void {
        while (this.countPixelActions(this.undoStack) > this.history.undoCount()) {
            this.removeOldestPixelAction(this.undoStack, false);
        }
        while (this.countPixelActions(this.redoStack) > this.history.redoCount()) {
            this.removeOldestPixelAction(this.redoStack, true);
        }
    }

    private countStructureHistoryBytes(): number {
        return [...this.undoStack, ...this.redoStack]
            .reduce((total, action) => total + (action.kind === 'structure' ? action.command.memoryBytes : 0), 0);
    }

    private totalHistoryMemoryBytes(): number {
        return this.history.memoryBytes() + this.countStructureHistoryBytes();
    }

    private trimStructureHistory(): void {
        this.syncPixelHistory();
        while (this.shouldTrimStructureHistory() && this.trimOldestHistoryAction()) { /* bounded by history budget */ }
        this.syncPixelHistory();
    }

    private shouldTrimStructureHistory(): boolean {
        return this.totalHistoryMemoryBytes() > this.maxHistoryBytes;
    }

    private trimOldestHistoryAction(): boolean {
        const trimUndo = this.undoStack.length > 0;
        const stack = trimUndo ? this.undoStack : this.redoStack;
        if (!stack.length) return false;
        const action = trimUndo ? stack[0] : stack[stack.length - 1];
        if (action.kind === 'pixels' && !this.discardOldestPixelHistory(trimUndo)) return true;
        this.removeHistoryStackEnd(stack, trimUndo);
        return true;
    }

    private removeHistoryStackEnd(stack: HistoryAction[], fromUndo: boolean): void {
        if (fromUndo) stack.shift();
        else stack.pop();
    }

    private cloneNode(n: LayerNode): LayerNode { return { ...n, vectorShapes: cloneVectorShapes(n.vectorShapes), layerStyles: n.layerStyles ? cloneLayerStyles(n.layerStyles) : undefined, comicClipBounds: n.comicClipBounds ? { ...n.comicClipBounds } : undefined, masks: cloneLayerMasks(n.masks), children: n.children.map((c) => this.cloneNode(c)) }; }
    private cloneNodeWithNewIds(n: LayerNode): LayerNode {
        return { ...n, id: crypto.randomUUID(), engineId: 0, vectorShapes: cloneVectorShapes(n.vectorShapes), layerStyles: n.layerStyles ? cloneLayerStyles(n.layerStyles) : undefined, comicClipBounds: n.comicClipBounds ? { ...n.comicClipBounds } : undefined, masks: cloneLayerMasks(n.masks), children: n.children.map((c) => this.cloneNodeWithNewIds(c)) };
    }
    private createLayerSnapshot(node: LayerNode): LayerSnapshot {
        const parent = this.parentOf(node);
        const pixels = new Map<string, Uint8Array>();
        const capture = (n: LayerNode) => { const px = this.readPixels(n); if (px) pixels.set(n.id, px); n.children.forEach(capture); };
        capture(node);
        const clone = this.cloneNode(node);
        return { node: clone, parentId: parent?.id ?? null, index: this.siblingsOf(node).indexOf(node), pixels, memoryBytes: this.snapshotMemoryBytes(clone, pixels) };
    }
    private applyPatchRaw(id: string, patch: LayerPatch): void {
        const n = this.nodes.get(id); if (!n) return;
        const fillChanged = n.type === 'fill' && patch.fillColor !== undefined && patch.fillColor !== n.fillColor;
        Object.assign(n, patch);
        if (patch.vectorShapes) n.vectorShapes = cloneVectorShapes(patch.vectorShapes);
        if (patch.layerStyles) n.layerStyles = normalizeLayerStyles(patch.layerStyles) ?? cloneLayerStyles(patch.layerStyles);
        this.pushProps(n);
        if (fillChanged) this.fillLayerPixelsRaw(n, n.fillColor ?? '#ffffff');
    }
    private moveRaw(id: string, index: number): boolean {
        const n = this.nodes.get(id); if (!n) return false;
        const siblings = this.siblingsOf(n), from = siblings.indexOf(n);
        if (from < 0) return false;
        const parentEngine = this.parentOf(n)?.engineId ?? 0;
        if (!this.comp.moveLayer(n.engineId, parentEngine, index)) return false;
        siblings.splice(from, 1); siblings.splice(Math.max(0, Math.min(index, siblings.length)), 0, n); return true;
    }
    private moveToParentRaw(id: string, parentId: string | null, index: number): boolean {
        const n = this.nodes.get(id); if (!n) return false;
        const parent = parentId ? this.nodes.get(parentId) : null;
        if (parentId && (!parent || parent.type !== 'group')) return false;
        if (parent === n || (parent && this.containsNode(n, parent))) return false;
        const oldSiblings = this.siblingsOf(n), oldIndex = oldSiblings.indexOf(n);
        if (oldIndex < 0) return false;
        const destination = parent ? parent.children : this.doc.layers;
        const destIndex = Math.max(0, Math.min(index, destination.length));
        const parentEngine = parent?.engineId ?? 0;
        if (!this.comp.moveLayer(n.engineId, parentEngine, destIndex)) return false;
        oldSiblings.splice(oldIndex, 1);
        const corrected = oldSiblings === destination ? Math.max(0, Math.min(destIndex, destination.length)) : Math.max(0, Math.min(destIndex, destination.length));
        destination.splice(corrected, 0, n);
        return true;
    }
    private containsNode(root: LayerNode, candidate: LayerNode): boolean {
        return root.children.some((child) => child === candidate || this.containsNode(child, candidate));
    }
    private removeRaw(id: string): boolean {
        const n = this.nodes.get(id); if (!n || !this.comp.removeLayer(n.engineId)) return false;
        const siblings = this.siblingsOf(n); siblings.splice(siblings.indexOf(n), 1);
        const forget = (x: LayerNode) => { this.nodes.delete(x.id); x.children.forEach(forget); }; forget(n); return true;
    }
    private restoreRaw(snapshot: LayerSnapshot): void {
        const parent = snapshot.parentId ? this.nodes.get(snapshot.parentId) ?? null : null;
        this.insertRestoredNode(snapshot.node, parent, snapshot.index, snapshot.pixels);
    }
    private restoreGroupedLayer(snapshot: LayerSnapshot, layerId: string): void {
        const emptySnapshot: LayerSnapshot = {
            ...snapshot,
            node: { ...snapshot.node, children: [] },
            pixels: new Map(),
        };
        this.restoreRaw(emptySnapshot);
        const group = this.nodes.get(snapshot.node.id);
        if (!group) return;
        if (this.moveToParentRaw(layerId, group.id, 0)) return;
        this.removeRaw(group.id);
    }
    private insertRestoredNode(src: LayerNode, parent: LayerNode | null, index: number, pixels: Map<string, Uint8Array>): LayerNode {
        // HistoryManager references deleted engineIds, so reuse them when they are available.
        const engineId = this.resolveRestoredEngineId(src.engineId);
        const node: LayerNode = { ...src, engineId, vectorShapes: cloneVectorShapes(src.vectorShapes), comicClipBounds: src.comicClipBounds ? { ...src.comicClipBounds } : undefined, masks: cloneLayerMasks(src.masks), children: [] };
        const siblings = parent ? parent.children : this.doc.layers;
        const at = Math.max(0, Math.min(index, siblings.length));
        this.addEngineLayer(node, parent, at, `No se pudo restaurar la capa ${node.name}`);
        siblings.splice(at, 0, node);
        this.nodes.set(node.id, node);
        this.pushProps(node);
        this.restoreLayerPixelData(node, pixels.get(node.id));
        src.children.forEach((child, childIndex) => this.insertRestoredNode(child, node, childIndex, pixels));
        return node;
    }
    private resolveRestoredEngineId(preferredId: number): number {
        const isInUse = [...this.nodes.values()].some((node) => node.engineId === preferredId);
        const engineId = preferredId > 0 && !isInUse ? preferredId : this.nextEngineId++;
        this.nextEngineId = Math.max(this.nextEngineId, engineId + 1);
        return engineId;
    }
    private addEngineLayer(node: LayerNode, parent: LayerNode | null, index: number, errorMessage: string): void {
        const parentEngineId = parent?.engineId ?? 0;
        const added = node.type === 'group'
            ? this.comp.addGroup(node.engineId, parentEngineId, index)
            : this.comp.addRaster(node.engineId, parentEngineId, index);
        if (!added) throw new Error(errorMessage);
    }
    private add(type: LayerType, name: string, parentId: string | undefined, index: number, extras: Partial<LayerNode> = {}): LayerNode {
        const parent = parentId ? this.nodes.get(parentId) ?? null : null;
        if (parent && parent.type !== 'group') throw new Error('Las capas solo pueden agregarse dentro de un grupo.');
        const node: LayerNode = {
            id: crypto.randomUUID(), engineId: this.nextEngineId++, type, name,
            visible: true, locked: false, opacity: 1, blendMode: 'normal', children: [], ...extras,
        };
        const siblings = parent ? parent.children : this.doc.layers;
        const at = index < 0 || index > siblings.length ? siblings.length : index;
        this.addEngineLayer(node, parent, at, `El motor rechazó crear la capa «${name}».`);
        siblings.splice(at, 0, node); this.nodes.set(node.id, node); this.pushProps(node); return node;
    }
    private fillLayerPixelsRaw(node: LayerNode, color: string): void {
        const layer = this.layerPixels(node); if (!layer) return;
        const { width, height } = this.doc;
        const match = /^#?([0-9a-f]{6})$/i.exec(color.trim());
        const hex = match?.[1] ?? 'ffffff';
        const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
        const pixels = new Uint8Array(width * height * 4);
        for (let i = 0; i < pixels.length; i += 4) { pixels[i] = r; pixels[i + 1] = g; pixels[i + 2] = b; pixels[i + 3] = 255; }
        layer.loadFromRGBA(pixels);
    }
    private adopt(src: LayerNode, parent: LayerNode | null, pixels: Map<string, Uint8Array>): void {
        // Versiones anteriores usaban "raster" para pintura; se normalizan a "paint" al abrir.
        const normalizedType: LayerType = src.type === 'raster' ? 'paint' : src.type;
        const node = this.add(normalizedType, src.name, parent?.id, -1, {
            visible: src.visible, locked: src.locked, opacity: src.opacity, blendMode: src.blendMode,
            layerStyles: src.layerStyles ? cloneLayerStyles(src.layerStyles) : undefined,
            fillColor: src.fillColor, filterKind: src.filterKind, filterStrength: src.filterStrength,
            vectorShapes: cloneVectorShapes(src.vectorShapes), comicClipBounds: src.comicClipBounds ? { ...src.comicClipBounds } : undefined, masks: cloneLayerMasks(src.masks), sourceName: src.sourceName, sourceLinkId: src.sourceLinkId, sourceLastModified: src.sourceLastModified, sourceFileSize: src.sourceFileSize,
            textContent: src.textContent, textX: src.textX, textY: src.textY, textFontFamily: src.textFontFamily, textFontSize: src.textFontSize, textColor: src.textColor, textStyle: src.textStyle, textAlign: src.textAlign, textLineHeight: src.textLineHeight, textLetterSpacing: src.textLetterSpacing, textStrokeColor: src.textStrokeColor, textStrokeWidth: src.textStrokeWidth, textBackgroundColor: src.textBackgroundColor,
        });
        this.nodes.delete(node.id); node.id = src.id; this.nodes.set(node.id, node);
        const px = pixels.get(src.id);
        this.restoreLayerPixelData(node, px);
        src.children.forEach((c) => this.adopt(c, node, pixels));
    }
    private restoreLayerPixelData(node: LayerNode, pixels?: Uint8Array): void {
        if (pixels && isPixelLayerType(node.type)) {
            this.layerPixels(node)?.loadFromRGBA(pixels);
            return;
        }
        if (node.type === 'fill' && node.fillColor) this.fillLayerPixelsRaw(node, node.fillColor);
    }
    private pushProps(n: LayerNode): void { this.comp.setProps(n.engineId, n.visible, n.opacity, blendModeFromManifest(n.blendMode)); }
    private parentOf(n: LayerNode): LayerNode | null {
        const find = (list: LayerNode[], parent: LayerNode | null): LayerNode | null | undefined =>
            list.reduce<LayerNode | null | undefined>((found, child) => {
                if (found !== undefined) return found;
                if (child === n) return parent;
                return find(child.children, child);
            }, undefined);
        return find(this.doc.layers, null) ?? null;
    }
    private siblingsOf(n: LayerNode): LayerNode[] { return this.parentOf(n)?.children ?? this.doc.layers; }

    private getLayerInsertionPointAbove(referenceLayerId?: string): { parentId?: string; index: number } {
        const reference = referenceLayerId ? this.nodes.get(referenceLayerId) : undefined;
        if (!reference) return { parentId: undefined, index: -1 };
        const siblings = this.siblingsOf(reference);
        const referenceIndex = siblings.indexOf(reference);
        if (referenceIndex < 0) return { parentId: undefined, index: -1 };
        return { parentId: this.parentOf(reference)?.id, index: referenceIndex + 1 };
    }
}
