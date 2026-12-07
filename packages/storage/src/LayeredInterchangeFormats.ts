import { unzlibSync, unzipSync } from 'fflate';
import { validateKraArchive } from './InterchangeFormats';
import type { VectorShape } from '@nvts/shared';

export interface ImportedRasterBounds {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

export interface ImportedPixelRegion extends ImportedRasterBounds {
    readonly pixels: Uint8Array;
}

export interface ImportedRasterLayer {
    readonly kind: 'paint' | 'group' | 'vector';
    readonly name: string;
    readonly visible: boolean;
    readonly locked: boolean;
    readonly opacity: number;
    readonly blendMode: 'normal' | 'multiply' | 'screen' | 'overlay';
    readonly pixels?: Uint8Array;
    readonly pixelRegions?: readonly ImportedPixelRegion[];
    readonly vectorShapes?: readonly VectorShape[];
    readonly vectorSvg?: string;
    readonly isPlaceholder?: boolean;
    /** Pixel rectangle stored by this layer. Omitted means the full document canvas. */
    readonly bounds?: ImportedRasterBounds;
    readonly children: readonly ImportedRasterLayer[];
}

export interface ImportedLayeredDocument {
    readonly width: number;
    readonly height: number;
    /** Stack order is bottom to top, matching PhotoMania's document model. */
    readonly layers: readonly ImportedRasterLayer[];
    readonly unsupportedLayers: number;
    readonly unsupportedLayerDetails?: readonly string[];
    readonly format: 'psd' | 'kra' | 'ai';
}

const MAX_PIXELS = 100_000_000;
const MAX_LAYERS = 512;
const MAX_LAYER_TILE_BYTES = 128 * 1024 * 1024;
const MAX_LAYER_STACK_BYTES = 384 * 1024 * 1024;
const MAX_LAYER_IMPORT_PEAK_BYTES = 512 * 1024 * 1024;
const KRA_TILE_WORKING_BYTES = 4 * 1024 * 1024;

function assertDimensions(width: number, height: number): void {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > MAX_PIXELS) {
        throw new Error('El documento contiene dimensiones no compatibles o supera el límite de importación.');
    }
}

function assertRange(bytes: Uint8Array, offset: number, length: number): void {
    if (offset < 0 || length < 0 || offset + length > bytes.length) throw new Error('El archivo está truncado o contiene datos de capas dañados.');
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
    return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function decodePackBits(source: Uint8Array, expectedLength: number): Uint8Array {
    const output = new Uint8Array(expectedLength);
    let sourceOffset = 0;
    let outputOffset = 0;
    while (sourceOffset < source.length && outputOffset < expectedLength) {
        const raw = source[sourceOffset++];
        const control = raw > 127 ? raw - 256 : raw;
        if (control >= 0) {
            const count = control + 1;
            assertRange(source, sourceOffset, count);
            if (outputOffset + count > expectedLength) throw new Error('La fila RLE de una capa PSD supera su tamaño esperado.');
            output.set(source.subarray(sourceOffset, sourceOffset + count), outputOffset);
            sourceOffset += count;
            outputOffset += count;
            continue;
        }
        if (control === -128) continue;
        assertRange(source, sourceOffset, 1);
        const count = 1 - control;
        if (outputOffset + count > expectedLength) throw new Error('La fila RLE de una capa PSD supera su tamaño esperado.');
        output.fill(source[sourceOffset++], outputOffset, outputOffset + count);
        outputOffset += count;
    }
    if (outputOffset !== expectedLength) throw new Error('La fila RLE de una capa PSD no se pudo reconstruir.');
    return output;
}

function restorePrediction(data: Uint8Array, width: number, height: number): void {
    for (let row = 0; row < height; row++) {
        const start = row * width;
        for (let column = 1; column < width; column++) data[start + column] = (data[start + column] + data[start + column - 1]) & 0xff;
    }
}

function decodePsdChannel(data: Uint8Array, width: number, height: number): Uint8Array {
    const pixels = width * height;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    assertRange(data, 0, 2);
    const compression = view.getUint16(0, false);
    if (compression === 0) {
        assertRange(data, 2, pixels);
        return data.slice(2, 2 + pixels);
    }
    if (compression === 2 || compression === 3) {
        let decoded: Uint8Array;
        try { decoded = unzlibSync(data.subarray(2)); }
        catch { throw new Error('No se pudo descomprimir un canal ZIP de una capa PSD.'); }
        if (decoded.length !== pixels) throw new Error('Un canal ZIP de una capa PSD tiene un tamaño inesperado.');
        if (compression === 3) restorePrediction(decoded, width, height);
        return decoded;
    }
    if (compression !== 1) throw new Error(`La capa PSD usa un tipo de compresión no compatible (${compression}).`);
    assertRange(data, 2, height * 2);
    let sourceOffset = 2;
    const rowLengths = new Uint16Array(height);
    for (let row = 0; row < height; row++) rowLengths[row] = view.getUint16(sourceOffset + row * 2, false);
    sourceOffset += height * 2;
    const decoded = new Uint8Array(pixels);
    for (let row = 0; row < height; row++) {
        const rowLength = rowLengths[row];
        assertRange(data, sourceOffset, rowLength);
        decoded.set(decodePackBits(data.subarray(sourceOffset, sourceOffset + rowLength), width), row * width);
        sourceOffset += rowLength;
    }
    return decoded;
}

type PsdRecord = {
    name: string;
    top: number;
    left: number;
    bottom: number;
    right: number;
    visible: boolean;
    opacity: number;
    blendMode: ImportedRasterLayer['blendMode'];
    section: number | null;
    channels: Array<{ id: number; length: number }>;
    pixels?: Uint8Array;
    bounds?: ImportedRasterBounds;
};

function parsePsdLayerNameAndSection(bytes: Uint8Array, start: number, length: number): { name: string; section: number | null } {
    const end = start + length;
    assertRange(bytes, start, length);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = start;

    assertRange(bytes, offset, 4);
    const maskLength = view.getUint32(offset, false);
    offset += 4;
    assertRange(bytes, offset, maskLength);
    offset += maskLength;

    assertRange(bytes, offset, 4);
    const blendRangesLength = view.getUint32(offset, false);
    offset += 4;
    assertRange(bytes, offset, blendRangesLength);
    offset += blendRangesLength;

    assertRange(bytes, offset, 1);
    const pascalLength = bytes[offset];
    assertRange(bytes, offset + 1, pascalLength);
    let name = new TextDecoder('macintosh').decode(bytes.subarray(offset + 1, offset + 1 + pascalLength));
    offset += Math.ceil((1 + pascalLength) / 4) * 4;

    let section: number | null = null;
    while (offset + 12 <= end) {
        const signature = ascii(bytes, offset, 4);
        if (signature !== '8BIM' && signature !== '8B64') break;

        const key = ascii(bytes, offset + 4, 4);
        const blockLength = view.getUint32(offset + 8, false);
        const contentStart = offset + 12;
        if (contentStart + blockLength > end) break;

        if (key === 'luni' && blockLength >= 4) {
            const codeUnitCount = view.getUint32(contentStart, false);
            const availableCodeUnits = Math.floor((blockLength - 4) / 2);
            const usableCodeUnits = Math.min(codeUnitCount, availableCodeUnits);
            const nameStart = contentStart + 4;
            const nameEnd = nameStart + usableCodeUnits * 2;
            const unicodeName = new TextDecoder('utf-16be').decode(bytes.subarray(nameStart, nameEnd)).replace(/^\uFEFF/u, '').replace(/\0+$/u, '');
            if (unicodeName.length > 0) name = unicodeName;
        }

        if ((key === 'lsct' || key === 'lsdk') && blockLength >= 4) {
            section = view.getUint32(contentStart, false);
        }

        offset = contentStart + blockLength + (blockLength & 1);
    }

    return { name: name.trim() || 'Capa importada', section };
}

function decodePsdRecordPixels(bytes: Uint8Array, record: PsdRecord, offset: number, documentWidth: number, documentHeight: number, retainedPixelBytes: number): number {
    const layerWidth = record.right - record.left;
    const layerHeight = record.bottom - record.top;
    if (layerWidth <= 0 || layerHeight <= 0 || layerWidth * layerHeight > MAX_PIXELS) return offset;
    const xStart = Math.max(0, record.left);
    const yStart = Math.max(0, record.top);
    const xEnd = Math.min(documentWidth, record.right);
    const yEnd = Math.min(documentHeight, record.bottom);
    const clippedWidth = Math.max(0, xEnd - xStart);
    const clippedHeight = Math.max(0, yEnd - yStart);
    if (clippedWidth === 0 || clippedHeight === 0) {
        return offset + record.channels.reduce((total, channel) => total + channel.length, 0);
    }

    const supportedChannelCount = record.channels.filter((channel) => [-1, 0, 1, 2, 3].includes(channel.id)).length;
    const channelWorkingBytes = layerWidth * layerHeight * supportedChannelCount;
    const outputBytes = clippedWidth * clippedHeight * 4;
    if (retainedPixelBytes + channelWorkingBytes + outputBytes > MAX_LAYER_IMPORT_PEAK_BYTES) {
        throw new Error('La importación por capas PSD superaría el límite seguro de memoria durante la decodificación. Abrilo aplanado.');
    }

    const channels = new Map<number, Uint8Array>();
    let cursor = offset;
    for (const channel of record.channels) {
        assertRange(bytes, cursor, channel.length);
        const block = bytes.subarray(cursor, cursor + channel.length);
        if (channel.id === -1 || channel.id === 0 || channel.id === 1 || channel.id === 2 || channel.id === 3) {
            channels.set(channel.id, decodePsdChannel(block, layerWidth, layerHeight));
        }
        cursor += channel.length;
    }
    const grayscale = channels.has(0) && !channels.has(1) && !channels.has(2);
    if (!channels.has(0) || (!grayscale && (!channels.has(1) || !channels.has(2)))) return cursor;
    const output = new Uint8Array(outputBytes);
    const red = channels.get(0)!;
    const green = channels.get(1);
    const blue = channels.get(2);
    const alpha = channels.get(-1) ?? channels.get(3);
    const sourceColumn = xStart - record.left;
    for (let y = yStart; y < yEnd; y++) {
        const sourceRow = (y - record.top) * layerWidth;
        const targetRow = (y - yStart) * clippedWidth * 4;
        for (let x = 0; x < clippedWidth; x++) {
            const source = sourceRow + sourceColumn + x;
            const target = targetRow + x * 4;
            output[target] = red[source];
            output[target + 1] = green?.[source] ?? red[source];
            output[target + 2] = blue?.[source] ?? red[source];
            output[target + 3] = alpha?.[source] ?? 255;
        }
    }
    record.pixels = output;
    record.bounds = { x: xStart, y: yStart, width: clippedWidth, height: clippedHeight };
    return cursor;
}

type MutableImportedRasterLayer = {
    kind: 'paint' | 'group';
    name: string;
    visible: boolean;
    locked: boolean;
    opacity: number;
    blendMode: ImportedRasterLayer['blendMode'];
    pixels?: Uint8Array;
    bounds?: ImportedRasterBounds;
    children: MutableImportedRasterLayer[];
};

function makeLayer(record: PsdRecord): MutableImportedRasterLayer {
    return {
        kind: 'paint', name: record.name, visible: record.visible, locked: false,
        opacity: record.opacity, blendMode: record.blendMode, pixels: record.pixels, bounds: record.bounds,
        children: [],
    };
}

function buildPsdTree(records: PsdRecord[]): ImportedRasterLayer[] {
    const root: MutableImportedRasterLayer[] = [];
    const groupStack: MutableImportedRasterLayer[] = [];
    const currentChildren = (): MutableImportedRasterLayer[] => groupStack[groupStack.length - 1]?.children ?? root;

    for (const record of records) {
        if (record.section === 3) {
            const group: MutableImportedRasterLayer = {
                kind: 'group',
                name: 'Grupo importado',
                visible: true,
                locked: false,
                opacity: 1,
                blendMode: 'normal',
                children: [],
            };
            currentChildren().push(group);
            groupStack.push(group);
            continue;
        }

        if (record.section === 1 || record.section === 2) {
            const group = groupStack.pop();
            if (!group) continue;
            group.name = record.name;
            group.visible = record.visible;
            group.opacity = record.opacity;
            group.blendMode = record.blendMode;
            continue;
        }

        if (record.section !== null && record.section !== 0) continue;
        if (record.pixels) currentChildren().push(makeLayer(record));
    }

    // Keep PSD record order as supplied by the file. The editor's layer panel
    // already presents its internal stack in reverse visual order.
    return root;
}

/** Imports every supported raster layer from an 8-bit RGB/grayscale PSD. */
export function decodePsdLayerStack(bytes: Uint8Array): ImportedLayeredDocument {
    if (bytes.length < 34 || ascii(bytes, 0, 4) !== '8BPS') throw new Error('El archivo no tiene una cabecera PSD válida.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint16(4, false) !== 1) throw new Error('La importación por capas admite PSD versión 1; PSB todavía no está soportado.');
    const channels = view.getUint16(12, false);
    const height = view.getUint32(14, false);
    const width = view.getUint32(18, false);
    const depth = view.getUint16(22, false);
    const colorMode = view.getUint16(24, false);
    assertDimensions(width, height);
    if (depth !== 8 || (colorMode !== 3 && colorMode !== 1)) throw new Error('La importación por capas PSD admite RGB o escala de grises a 8 bits por canal.');
    let offset = 26;
    for (let section = 0; section < 2; section++) {
        assertRange(bytes, offset, 4);
        const length = view.getUint32(offset, false);
        offset += 4 + length;
        assertRange(bytes, offset - length - 4, length + 4);
    }
    assertRange(bytes, offset, 4);
    const layerMaskLength = view.getUint32(offset, false);
    const layerMaskStart = offset + 4;
    assertRange(bytes, layerMaskStart, layerMaskLength);
    if (layerMaskLength < 4) return { width, height, layers: [], unsupportedLayers: 0, format: 'psd' };
    const layerInfoLength = view.getUint32(layerMaskStart, false);
    if (layerInfoLength < 2) return { width, height, layers: [], unsupportedLayers: 0, format: 'psd' };
    const layerInfoStart = layerMaskStart + 4;
    const layerInfoEnd = layerInfoStart + layerInfoLength;
    assertRange(bytes, layerInfoStart, layerInfoLength);
    let cursor = layerInfoStart;
    let layerCount = view.getInt16(cursor, false);
    cursor += 2;
    layerCount = Math.abs(layerCount);
    if (layerCount > MAX_LAYERS) throw new Error('El PSD supera el límite de 512 capas importables.');
    const records: PsdRecord[] = [];
    for (let index = 0; index < layerCount; index++) {
        assertRange(bytes, cursor, 18);
        const top = view.getInt32(cursor, false);
        const left = view.getInt32(cursor + 4, false);
        const bottom = view.getInt32(cursor + 8, false);
        const right = view.getInt32(cursor + 12, false);
        const channelCount = view.getUint16(cursor + 16, false);
        cursor += 18;
        if (channelCount > 64) throw new Error('Una capa PSD declara demasiados canales.');
        const channelInfo: PsdRecord['channels'] = [];
        for (let channel = 0; channel < channelCount; channel++) {
            assertRange(bytes, cursor, 6);
            channelInfo.push({ id: view.getInt16(cursor, false), length: view.getUint32(cursor + 2, false) });
            cursor += 6;
        }
        assertRange(bytes, cursor, 16);
        const signature = ascii(bytes, cursor, 4);
        const blendKey = ascii(bytes, cursor + 4, 4);
        if (signature !== '8BIM' && signature !== '8B64') throw new Error('Una capa PSD contiene una firma de mezcla no válida.');
        const opacity = bytes[cursor + 8] / 255;
        const flags = bytes[cursor + 10];
        const extraLength = view.getUint32(cursor + 12, false);
        cursor += 16;
        const metadata = parsePsdLayerNameAndSection(bytes, cursor, extraLength);
        cursor += extraLength;
        const blends: Record<string, ImportedRasterLayer['blendMode']> = { norm: 'normal', 'mul ': 'multiply', scrn: 'screen', over: 'overlay' };
        records.push({
            name: metadata.name, top, left, bottom, right,
            visible: (flags & 0x02) === 0, opacity,
            blendMode: blends[blendKey] ?? 'normal', section: metadata.section, channels: channelInfo,
        });
    }
    const estimatedStackBytes = records.reduce((total, record) => {
        if (record.section !== null && record.section !== 0) return total;
        const clippedWidth = Math.max(0, Math.min(width, record.right) - Math.max(0, record.left));
        const clippedHeight = Math.max(0, Math.min(height, record.bottom) - Math.max(0, record.top));
        return total + clippedWidth * clippedHeight * 4;
    }, 0);
    if (estimatedStackBytes > MAX_LAYER_STACK_BYTES) {
        throw new Error('Las áreas visibles de las capas PSD superan el límite seguro de 384 MiB para importar capas; abrilo aplanado.');
    }
    let channelOffset = cursor;
    let retainedPixelBytes = 0;
    let unsupportedLayers = 0;
    for (const record of records) {
        if (record.channels.some((channel) => channel.id === -2 || channel.id === -3)) unsupportedLayers++;
        if (record.section === 1 || record.section === 2 || record.section === 3) {
            channelOffset += record.channels.reduce((sum, channel) => sum + channel.length, 0);
            continue;
        }
        const before = channelOffset;
        try {
            channelOffset = decodePsdRecordPixels(bytes, record, channelOffset, width, height, retainedPixelBytes);
            retainedPixelBytes += record.pixels?.byteLength ?? 0;
            if (!record.pixels) unsupportedLayers++;
        } catch {
            unsupportedLayers++;
            channelOffset = before + record.channels.reduce((sum, channel) => sum + channel.length, 0);
        }
    }
    if (channelOffset > layerInfoEnd) throw new Error('Los datos de canales de las capas PSD superan la sección declarada.');
    const layers = buildPsdTree(records);
    return { width, height, layers, unsupportedLayers, format: 'psd' };
}

interface XmlNode { name: string; attributes: Record<string, string>; children: XmlNode[]; text: string }

function decodeXmlEntities(value: string): string {
    return value.replace(/&(?:amp|lt|gt|quot|apos|#(\d+)|#x([\da-f]+));/gi, (match, decimal: string, hex: string) => {
        if (match === '&amp;') return '&';
        if (match === '&lt;') return '<';
        if (match === '&gt;') return '>';
        if (match === '&quot;') return '"';
        if (match === '&apos;') return "'";
        const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function findXmlMarkupEnd(xml: string, start: number): number {
    let quote = '';
    let subsetDepth = 0;

    for (let index = start + 1; index < xml.length; index++) {
        const character = xml[index];
        if (quote) {
            if (character === quote) quote = '';
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (xml.startsWith('<!DOCTYPE', start) && character === '[') subsetDepth++;
        if (xml.startsWith('<!DOCTYPE', start) && character === ']') subsetDepth = Math.max(0, subsetDepth - 1);
        if (character === '>' && subsetDepth === 0) return index;
    }

    throw new Error('El maindoc.xml del KRA contiene una etiqueta XML incompleta.');
}

function stripXmlDoctype(xml: string): string {
    let sanitized = xml;
    let declarationStart = sanitized.search(/<!DOCTYPE\b/i);
    while (declarationStart >= 0) {
        const declarationEnd = findXmlMarkupEnd(sanitized, declarationStart);
        sanitized = `${sanitized.slice(0, declarationStart)}${sanitized.slice(declarationEnd + 1)}`;
        declarationStart = sanitized.search(/<!DOCTYPE\b/i);
    }
    return sanitized;
}

function parseKraXml(xml: string): XmlNode {
    const source = stripXmlDoctype(xml);
    if (/<!ENTITY\b/i.test(source)) throw new Error('El KRA contiene entidades XML personalizadas fuera de su DOCTYPE.');

    const root: XmlNode = { name: '#document', attributes: {}, children: [], text: '' };
    const stack: XmlNode[] = [root];
    let cursor = 0;

    while (cursor < source.length) {
        const tagStart = source.indexOf('<', cursor);
        if (tagStart < 0) break;
        if (tagStart > cursor) stack[stack.length - 1].text += decodeXmlEntities(source.slice(cursor, tagStart));

        if (source.startsWith('<!--', tagStart)) {
            const commentEnd = source.indexOf('-->', tagStart + 4);
            if (commentEnd < 0) throw new Error('El maindoc.xml del KRA contiene un comentario incompleto.');
            cursor = commentEnd + 3;
            continue;
        }

        if (source.startsWith('<![CDATA[', tagStart)) {
            const cdataEnd = source.indexOf(']]>', tagStart + 9);
            if (cdataEnd < 0) throw new Error('El maindoc.xml del KRA contiene una sección CDATA incompleta.');
            cursor = cdataEnd + 3;
            continue;
        }

        if (source.startsWith('<?', tagStart)) {
            const instructionEnd = source.indexOf('?>', tagStart + 2);
            if (instructionEnd < 0) throw new Error('El maindoc.xml del KRA contiene una instrucción XML incompleta.');
            cursor = instructionEnd + 2;
            continue;
        }

        const tagEnd = findXmlMarkupEnd(source, tagStart);
        const token = source.slice(tagStart, tagEnd + 1);
        cursor = tagEnd + 1;

        if (/^<!DOCTYPE\b/i.test(token) || /^<!/.test(token)) continue;

        if (/^<\//.test(token)) {
            const closingName = /^<\/\s*([\w:.-]+)/.exec(token)?.[1].split(':').pop();
            if (!closingName || stack.length === 1 || stack[stack.length - 1].name !== closingName) {
                throw new Error('El maindoc.xml del KRA contiene etiquetas XML desbalanceadas.');
            }
            stack.pop();
            continue;
        }

        const nameMatch = /^<\s*([\w:.-]+)/.exec(token);
        if (!nameMatch) continue;
        const name = nameMatch[1].split(':').pop() ?? nameMatch[1];
        const attributes: Record<string, string> = {};
        const body = token.slice(nameMatch[0].length, -1);
        const attributePattern = /([\w:.-]+)\s*=\s*(["'])(.*?)\2/gs;
        for (const match of body.matchAll(attributePattern)) {
            const attributeName = match[1].split(':').pop() ?? match[1];
            attributes[attributeName] = decodeXmlEntities(match[3]);
        }

        const node: XmlNode = { name, attributes, children: [], text: '' };
        stack[stack.length - 1].children.push(node);
        if (!/\/\s*>$/.test(token)) stack.push(node);
    }

    if (stack.length !== 1) throw new Error('El maindoc.xml del KRA contiene nodos sin cerrar.');
    return root;
}

function parseTileHeader(bytes: Uint8Array): { tileWidth: number; tileHeight: number; pixelSize: number; tileCount: number; offset: number } {
    const headerEnd = (() => {
        const text = ascii(bytes, 0, Math.min(bytes.length, 512));
        const match = /(?:^|\n)DATA\s+(\d+)\s*\n/.exec(text);
        if (!match) throw new Error('Una capa KRA contiene una cabecera de tiles no válida.');
        return { count: Number(match[1]), offset: match.index + match[0].length };
    })();
    const headerText = ascii(bytes, 0, headerEnd.offset);
    const value = (key: string): number => {
        const match = new RegExp(`(?:^|\\n)${key}\\s+(\\d+)\\s*(?:\\n|$)`).exec(headerText);
        if (!match) throw new Error(`No se encontró ${key} en la cabecera de una capa KRA.`);
        return Number(match[1]);
    };
    const tileWidth = value('TILEWIDTH');
    const tileHeight = value('TILEHEIGHT');
    const pixelSize = value('PIXELSIZE');
    if (tileWidth < 1 || tileHeight < 1 || tileWidth > 512 || tileHeight > 512 || ![2, 4, 8].includes(pixelSize)) {
        throw new Error('La capa KRA usa tamaño de tile o profundidad de color no admitidos.');
    }
    if (headerEnd.count > 100_000) throw new Error('La capa KRA contiene demasiados tiles.');
    return { tileWidth, tileHeight, pixelSize, tileCount: headerEnd.count, offset: headerEnd.offset };
}

function decodeLzf(source: Uint8Array, expectedLength: number): Uint8Array {
    const output = new Uint8Array(expectedLength);
    let input = 0;
    let out = 0;
    while (input < source.length && out < expectedLength) {
        const control = source[input++];
        if (control < 32) {
            const length = control + 1;
            assertRange(source, input, length);
            if (out + length > output.length) throw new Error('Un tile LZF de KRA supera su tamaño esperado.');
            output.set(source.subarray(input, input + length), out);
            input += length;
            out += length;
            continue;
        }
        let length = control >> 5;
        let reference = out - ((control & 0x1f) << 8) - 1;
        if (length === 7) { assertRange(source, input, 1); length += source[input++]; }
        assertRange(source, input, 1);
        reference -= source[input++];
        length += 2;
        if (reference < 0 || out + length > output.length) throw new Error('La referencia LZF de un tile KRA está dañada.');
        for (let index = 0; index < length; index++) output[out++] = output[reference++];
    }
    if (out !== expectedLength) throw new Error('No se pudo reconstruir un tile de KRA completo.');
    return output;
}

type KraPixelSpec = {
    readonly model: 'rgba' | 'graya';
    readonly bytesPerChannel: 1 | 2;
    readonly pixelSize: 2 | 4 | 8;
};

function readKraChannelSample(bytes: Uint8Array, offset: number, bytesPerChannel: 1 | 2): number {
    return bytes[offset + (bytesPerChannel - 1)] ?? 0;
}

function decodeKraLayerTiles(
    bytes: Uint8Array,
    docWidth: number,
    docHeight: number,
    x: number,
    y: number,
    defaultPixel: Uint8Array,
    pixelSpec: KraPixelSpec,
    maxRetainedBytes: number,
): ImportedPixelRegion[] {
    const header = parseTileHeader(bytes);
    if (header.pixelSize !== pixelSpec.pixelSize) {
        throw new Error(`El tile KRA declara ${header.pixelSize} bytes por píxel, pero su espacio de color requiere ${pixelSpec.pixelSize}.`);
    }

    const { model, bytesPerChannel } = pixelSpec;
    const channelCount = model === 'rgba' ? 4 : 2;
    const readDefault = (channel: number): number => readKraChannelSample(defaultPixel, channel * bytesPerChannel, bytesPerChannel);
    const defaultRed = model === 'rgba' ? readDefault(2) : readDefault(0);
    const defaultGreen = model === 'rgba' ? readDefault(1) : defaultRed;
    const defaultBlue = model === 'rgba' ? readDefault(0) : defaultRed;
    const defaultAlpha = readDefault(channelCount - 1);
    const defaultIsOpaque = defaultAlpha > 0;
    const regions: ImportedPixelRegion[] = [];
    let retainedBytes = 0;
    let defaultRegion: ImportedPixelRegion | null = null;

    if (defaultIsOpaque) {
        const fullBytes = docWidth * docHeight * 4;
        if (fullBytes > maxRetainedBytes) {
            throw new Error('La importación por capas KRA superaría el límite seguro de memoria de 512 MiB; abrilo aplanado.');
        }
        const pixels = new Uint8Array(fullBytes);
        for (let offset = 0; offset < pixels.length; offset += 4) {
            pixels[offset] = defaultRed;
            pixels[offset + 1] = defaultGreen;
            pixels[offset + 2] = defaultBlue;
            pixels[offset + 3] = defaultAlpha;
        }
        defaultRegion = { x: 0, y: 0, width: docWidth, height: docHeight, pixels };
        retainedBytes = fullBytes;
    }

    let cursor = header.offset;
    const tilePixels = header.tileWidth * header.tileHeight;
    const planeSize = tilePixels * bytesPerChannel;
    const rawLength = tilePixels * pixelSpec.pixelSize;

    for (let tile = 0; tile < header.tileCount; tile++) {
        const lineEnd = bytes.indexOf(10, cursor);
        if (lineEnd < 0) throw new Error('Una entrada tile de KRA no termina correctamente.');
        const descriptor = ascii(bytes, cursor, lineEnd - cursor).trim().split(',');
        cursor = lineEnd + 1;
        if (descriptor.length !== 4) throw new Error('Una entrada tile de KRA tiene metadatos incorrectos.');

        const tileX = Number(descriptor[0]);
        const tileY = Number(descriptor[1]);
        const compressionName = descriptor[2].toUpperCase();
        const payloadLength = Number(descriptor[3]);
        if (!Number.isInteger(tileX) || !Number.isInteger(tileY) || !Number.isInteger(payloadLength) || payloadLength < 1 || payloadLength > MAX_LAYER_TILE_BYTES) {
            throw new Error('Una entrada tile de KRA tiene coordenadas o tamaño no válidos.');
        }
        assertRange(bytes, cursor, payloadLength);
        const compressionFlag = bytes[cursor];
        const payload = bytes.subarray(cursor + 1, cursor + payloadLength);
        cursor += payloadLength;
        if (compressionName !== 'LZF' && compressionName !== 'NONE') {
            throw new Error('KRA usa un tipo de compresión de tile no admitido.');
        }

        let decoded: Uint8Array;
        if (compressionFlag === 0) {
            if (payload.length !== rawLength) throw new Error('Un tile sin comprimir de KRA tiene tamaño incorrecto.');
            decoded = payload;
        } else if (compressionFlag === 1) {
            decoded = decodeLzf(payload, rawLength);
        } else {
            throw new Error('Un tile KRA contiene un indicador de compresión desconocido.');
        }

        const readChannel = (pixelIndex: number, channelIndex: number): number => {
            const channelOffset = compressionFlag === 0
                ? (pixelIndex * channelCount + channelIndex) * bytesPerChannel
                : channelIndex * planeSize + pixelIndex * bytesPerChannel;
            return readKraChannelSample(decoded, channelOffset, bytesPerChannel);
        };
        const originX = x + tileX;
        const originY = y + tileY;
        const clipLeft = Math.max(0, -originX);
        const clipTop = Math.max(0, -originY);
        const clipRight = Math.min(header.tileWidth, docWidth - originX);
        const clipBottom = Math.min(header.tileHeight, docHeight - originY);
        if (clipRight <= clipLeft || clipBottom <= clipTop) continue;

        let minLocalX = defaultRegion ? clipLeft : header.tileWidth;
        let minLocalY = defaultRegion ? clipTop : header.tileHeight;
        let maxLocalX = defaultRegion ? clipRight - 1 : -1;
        let maxLocalY = defaultRegion ? clipBottom - 1 : -1;
        if (!defaultRegion) {
            for (let localY = clipTop; localY < clipBottom; localY++) {
                for (let localX = clipLeft; localX < clipRight; localX++) {
                    const local = localY * header.tileWidth + localX;
                    if (readChannel(local, channelCount - 1) === 0) continue;
                    minLocalX = Math.min(minLocalX, localX);
                    minLocalY = Math.min(minLocalY, localY);
                    maxLocalX = Math.max(maxLocalX, localX);
                    maxLocalY = Math.max(maxLocalY, localY);
                }
            }
        }
        if (maxLocalX < minLocalX || maxLocalY < minLocalY) continue;

        const regionWidth = maxLocalX - minLocalX + 1;
        const regionHeight = maxLocalY - minLocalY + 1;
        const regionBytes = regionWidth * regionHeight * 4;
        const nextRetainedBytes = retainedBytes + (defaultRegion ? 0 : regionBytes);
        if (nextRetainedBytes > maxRetainedBytes) {
            throw new Error('La importación por capas KRA superaría el límite seguro de memoria de 512 MiB; abrilo aplanado.');
        }

        const regionPixels = new Uint8Array(regionBytes);
        for (let localY = minLocalY; localY <= maxLocalY; localY++) {
            for (let localX = minLocalX; localX <= maxLocalX; localX++) {
                const local = localY * header.tileWidth + localX;
                const target = ((localY - minLocalY) * regionWidth + localX - minLocalX) * 4;
                if (model === 'rgba') {
                    regionPixels[target] = readChannel(local, 2);
                    regionPixels[target + 1] = readChannel(local, 1);
                    regionPixels[target + 2] = readChannel(local, 0);
                    regionPixels[target + 3] = readChannel(local, 3);
                    continue;
                }
                const gray = readChannel(local, 0);
                regionPixels[target] = gray;
                regionPixels[target + 1] = gray;
                regionPixels[target + 2] = gray;
                regionPixels[target + 3] = readChannel(local, 1);
            }
        }

        const region: ImportedPixelRegion = {
            x: originX + minLocalX,
            y: originY + minLocalY,
            width: regionWidth,
            height: regionHeight,
            pixels: regionPixels,
        };
        if (defaultRegion) {
            writeRegionToPixelRegion(defaultRegion, region);
        } else {
            regions.push(region);
            retainedBytes += regionBytes;
        }
    }

    if (defaultRegion) return [defaultRegion];
    return regions;
}

function writeRegionToPixelRegion(target: ImportedPixelRegion, source: ImportedPixelRegion): void {
    const left = Math.max(target.x, source.x);
    const top = Math.max(target.y, source.y);
    const right = Math.min(target.x + target.width, source.x + source.width);
    const bottom = Math.min(target.y + target.height, source.y + source.height);
    for (let y = top; y < bottom; y++) {
        const sourceOffset = ((y - source.y) * source.width + left - source.x) * 4;
        const targetOffset = ((y - target.y) * target.width + left - target.x) * 4;
        const bytes = (right - left) * 4;
        target.pixels.set(source.pixels.subarray(sourceOffset, sourceOffset + bytes), targetOffset);
    }
}

function countImportedPaintLayers(layers: readonly ImportedRasterLayer[]): number {
    return layers.reduce((count, layer) => count + (layer.kind === 'paint' ? 1 : 0) + countImportedPaintLayers(layer.children), 0);
}

function countImportedLayers(layers: readonly ImportedRasterLayer[]): number {
    return layers.reduce((count, layer) => count + 1 + countImportedLayers(layer.children), 0);
}

function findKraEntryName(entries: ReadonlyMap<string, number>, imageName: string, layerFileName: string): string | undefined {
    const candidates = [
        `${imageName}/layers/${layerFileName}`,
        `layers/${layerFileName}`,
    ];
    for (const candidate of candidates) if (entries.has(candidate)) return candidate;
    const suffix = `/layers/${layerFileName}`;
    for (const name of entries.keys()) if (name.endsWith(suffix)) return name;
    return undefined;
}

function extractKraEntries(bytes: Uint8Array, names: ReadonlySet<string>): Record<string, Uint8Array> {
    return unzipSync(bytes, { filter: (entry) => names.has(entry.name) });
}

type KraUnsupportedImportState = {
    count: number;
    reasons: string[];
    retainedBytes: number;
};

const KRA_VECTOR_SVG_LIMIT = 8 * 1024 * 1024;

function parseSvgNumber(value: string | undefined, fallback: number): number | null {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function parseSvgViewBox(root: XmlNode, width: number, height: number): { x: number; y: number; scaleX: number; scaleY: number } | null {
    const values = (root.attributes.viewBox ?? '').trim().split(/[\s,]+/).map(Number);
    if (values.length !== 4 || values.some((value) => !Number.isFinite(value)) || values[2] <= 0 || values[3] <= 0) return null;
    return { x: values[0], y: values[1], scaleX: width / values[2], scaleY: height / values[3] };
}

function parseSvgPaint(node: XmlNode, viewport: { x: number; y: number; scaleX: number; scaleY: number }, id: number): VectorShape | null {
    const style = Object.fromEntries((node.attributes.style ?? '').split(';').map((part) => part.split(':', 2).map((value) => value.trim())).filter((part) => part.length === 2));
    const fill = style.fill ?? node.attributes.fill ?? '#000000';
    const stroke = style.stroke ?? node.attributes.stroke ?? 'none';
    const fillOpacity = parseSvgNumber(style['fill-opacity'] ?? node.attributes['fill-opacity'], 1);
    const strokeOpacity = parseSvgNumber(style['stroke-opacity'] ?? node.attributes['stroke-opacity'], 1);
    const opacity = parseSvgNumber(style.opacity ?? node.attributes.opacity, 1);
    const strokeWidth = parseSvgNumber(style['stroke-width'] ?? node.attributes['stroke-width'], 1);
    if (fillOpacity === null || strokeOpacity === null || opacity === null || strokeWidth === null || Math.abs(fillOpacity - strokeOpacity) > 0.0001) return null;
    const transform = node.attributes.transform ?? '';
    if (transform && !/^\s*translate\(\s*[-+\d.e]+(?:[\s,]+[-+\d.e]+)?\s*\)\s*$/i.test(transform)) return null;
    const translate = transform.match(/translate\(\s*([-+\d.e]+)(?:[\s,]+([-+\d.e]+))?\s*\)/i);
    const offsetX = translate ? Number(translate[1]) : 0;
    const offsetY = translate ? Number(translate[2] ?? 0) : 0;
    let x: number;
    let y: number;
    let width: number;
    let height: number;
    let kind: VectorShape['kind'];
    if (node.name === 'ellipse' || node.name === 'circle') {
        const radiusX = parseSvgNumber(node.attributes.rx ?? node.attributes.r, 0);
        const radiusY = parseSvgNumber(node.attributes.ry ?? node.attributes.r, 0);
        const centerX = parseSvgNumber(node.attributes.cx, 0);
        const centerY = parseSvgNumber(node.attributes.cy, 0);
        if (radiusX === null || radiusY === null || centerX === null || centerY === null || radiusX <= 0 || radiusY <= 0) return null;
        x = centerX - radiusX;
        y = centerY - radiusY;
        width = radiusX * 2;
        height = radiusY * 2;
        kind = 'ellipse';
    } else if (node.name === 'rect' && !node.attributes.rx && !node.attributes.ry) {
        const rectX = parseSvgNumber(node.attributes.x, 0);
        const rectY = parseSvgNumber(node.attributes.y, 0);
        const rectWidth = parseSvgNumber(node.attributes.width, 0);
        const rectHeight = parseSvgNumber(node.attributes.height, 0);
        if (rectX === null || rectY === null || rectWidth === null || rectHeight === null || rectWidth <= 0 || rectHeight <= 0) return null;
        x = rectX;
        y = rectY;
        width = rectWidth;
        height = rectHeight;
        kind = 'rectangle';
    } else {
        return null;
    }
    x = (x + offsetX - viewport.x) * viewport.scaleX;
    y = (y + offsetY - viewport.y) * viewport.scaleY;
    width *= viewport.scaleX;
    height *= viewport.scaleY;
    return {
        id: `kra-svg-${id}`,
        kind,
        x,
        y,
        width,
        height,
        color: fill !== 'none' ? fill : stroke !== 'none' ? stroke : '#000000',
        fillColor: fill === 'none' ? 'transparent' : fill,
        strokeColor: stroke === 'none' ? 'transparent' : stroke,
        fillEnabled: fill !== 'none',
        strokeEnabled: stroke !== 'none',
        opacity: Math.max(0, Math.min(1, opacity * fillOpacity)),
        strokeWidth: stroke === 'none' ? 0 : strokeWidth * (viewport.scaleX + viewport.scaleY) / 2,
        lineCap: node.attributes['stroke-linecap'] === 'square' ? 'square' : node.attributes['stroke-linecap'] === 'butt' ? 'butt' : 'round',
        lineJoin: node.attributes['stroke-linejoin'] === 'bevel' ? 'bevel' : node.attributes['stroke-linejoin'] === 'miter' ? 'miter' : 'round',
    };
}

function parseKraSvgVectorShapes(svg: string, width: number, height: number, offsetX: number, offsetY: number): VectorShape[] | null {
    let root: XmlNode;
    try { root = parseKraXml(svg); }
    catch { return null; }
    const svgRoot = root.children.find((child) => child.name === 'svg');
    if (!svgRoot) return null;
    if (svgRoot.children.some((child) => child.name === 'defs' && child.children.length > 0)) return null;
    const viewport = parseSvgViewBox(svgRoot, width, height);
    if (!viewport) return null;
    const shapes: VectorShape[] = [];
    const elements = svgRoot.children.filter((child) => child.name !== 'defs' && child.name !== 'title' && child.name !== 'desc');
    if (elements.length === 0) return null;
    for (const element of elements) {
        const shape = parseSvgPaint(element, viewport, shapes.length);
        if (!shape || element.children.length > 0) return null;
        shapes.push({ ...shape, x: shape.x + offsetX, y: shape.y + offsetY });
    }
    return shapes;
}

function findKraVectorSvgPath(entries: ReadonlyMap<string, number>, imageName: string, layerFileName: string): string | undefined {
    const suffix = `/layers/${layerFileName}.shapelayer/content.svg`;
    const candidates = [`${imageName}${suffix}`, `layers/${layerFileName}.shapelayer/content.svg`];
    for (const candidate of candidates) if (entries.has(candidate)) return candidate;
    for (const path of entries.keys()) if (path.endsWith(suffix)) return path;
    return undefined;
}

const SAFE_KRA_SVG_ELEMENTS = new Set([
    'svg', 'g', 'defs', 'ellipse', 'circle', 'rect', 'line', 'polyline', 'polygon', 'path',
    'text', 'tspan', 'title', 'desc', 'linearGradient', 'radialGradient', 'stop', 'clipPath',
    'mask', 'pattern', 'style', 'symbol',
]);

function escapeXmlAttribute(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function serializeSafeSvgNode(node: XmlNode, unsupported: { count: number }): string {
    if (!SAFE_KRA_SVG_ELEMENTS.has(node.name)) {
        unsupported.count++;
        return '';
    }
    const attributes = Object.entries(node.attributes).flatMap(([name, value]) => {
        if (/^on/i.test(name) || name === 'base') { unsupported.count++; return []; }
        if (name === 'href' && !value.startsWith('#') && !/^data:image\/(?:png|jpeg|webp);base64,/i.test(value)) {
            unsupported.count++;
            return [];
        }
        if (/url\((?!\s*["']?#)/i.test(value) || (name === 'style' && /@import|expression\s*\(/i.test(value))) {
            unsupported.count++;
            return [];
        }
        return [` ${name}="${escapeXmlAttribute(value)}"`];
    });
    if (node.name === 'style' && /@import|expression\s*\(|url\((?!\s*["']?#)/i.test(node.text)) {
        unsupported.count++;
        return '';
    }
    const children = node.children.map((child) => serializeSafeSvgNode(child, unsupported)).join('');
    const text = node.text ? escapeXmlAttribute(node.text) : '';
    return `<${node.name}${attributes.join('')}>${text}${children}</${node.name}>`;
}

function sanitizeKraVectorSvg(svg: string, width: number, height: number): { svg: string; strippedElements: number } | null {
    let root: XmlNode;
    try { root = parseKraXml(svg); }
    catch { return null; }
    const svgRoot = root.children.find((child) => child.name === 'svg');
    if (!svgRoot) return null;
    const attributes: Record<string, string> = { ...svgRoot.attributes, width: `${width}px`, height: `${height}px` };
    if (!attributes.viewBox) attributes.viewBox = `0 0 ${width} ${height}`;
    const sanitizedRoot = { ...svgRoot, attributes };
    const removed = { count: 0 };
    return { svg: serializeSafeSvgNode(sanitizedRoot, removed), strippedElements: removed.count };
}

function decodeKraVectorLayer(
    node: XmlNode,
    bytes: Uint8Array,
    archiveEntries: ReadonlyMap<string, number>,
    imageName: string,
    width: number,
    height: number,
    unsupported: KraUnsupportedImportState,
): ImportedRasterLayer {
    const name = node.attributes.name || 'Capa vectorial KRA';
    const visible = node.attributes.visible !== '0' && node.attributes.visible !== 'false';
    const locked = node.attributes.locked === '1';
    const opacityValue = Number(node.attributes.opacity ?? 255);
    const opacity = Math.max(0, Math.min(1, opacityValue > 1 ? opacityValue / 255 : opacityValue));
    const composite = node.attributes.compositeop ?? 'normal';
    const blendMode = composite.includes('multiply') ? 'multiply' : composite.includes('screen') ? 'screen' : composite.includes('overlay') ? 'overlay' : 'normal';
    const filename = node.attributes.filename;
    const offsetX = Number(node.attributes.x ?? 0);
    const offsetY = Number(node.attributes.y ?? 0);
    if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) {
        unsupported.count++;
        unsupported.reasons.push(`${name}: posición vectorial no válida`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }
    const svgPath = filename ? findKraVectorSvgPath(archiveEntries, imageName, filename) : undefined;
    if (!svgPath || (archiveEntries.get(svgPath) ?? 0) > KRA_VECTOR_SVG_LIMIT) {
        unsupported.count++;
        unsupported.reasons.push(`${name}: no se encontró un SVG individual válido o supera el límite de 8 MiB`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }
    let svgBytes: Uint8Array;
    try { svgBytes = extractKraEntries(bytes, new Set([svgPath]))[svgPath]; }
    catch {
        unsupported.count++;
        unsupported.reasons.push(`${name}: no se pudo descomprimir su SVG individual`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }
    if (!svgBytes) {
        unsupported.count++;
        unsupported.reasons.push(`${name}: el SVG individual está vacío`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }
    let svg: string;
    try { svg = new TextDecoder('utf-8', { fatal: true }).decode(svgBytes); }
    catch {
        unsupported.count++;
        unsupported.reasons.push(`${name}: el SVG individual no usa UTF-8 válido`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }
    const vectorShapes = parseKraSvgVectorShapes(svg, width, height, offsetX, offsetY);
    if (vectorShapes) {
        return { kind: 'vector', name, visible, locked, opacity, blendMode, vectorShapes, children: [] };
    }
    const sanitizedSvg = sanitizeKraVectorSvg(svg, width, height);
    if (!sanitizedSvg) {
        unsupported.count++;
        unsupported.reasons.push(`${name}: no se pudo interpretar su SVG de forma segura`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }
    unsupported.count += 1 + sanitizedSvg.strippedElements;
    unsupported.reasons.push(`${name}: su SVG se rasterizará individualmente; ${sanitizedSvg.strippedElements} elementos no compatibles se excluyeron por seguridad o falta de soporte`);
    const positionedSvg = offsetX === 0 && offsetY === 0
        ? sanitizedSvg.svg
        : sanitizedSvg.svg.replace('<svg ', `<svg transform="translate(${offsetX} ${offsetY})" `);
    return { kind: 'paint', name, visible, locked, opacity, blendMode, vectorSvg: positionedSvg, children: [] };
}

function createKraPlaceholderLayer(
    name: string,
    visible: boolean,
    locked: boolean,
    opacity: number,
    blendMode: ImportedRasterLayer['blendMode'],
    width: number,
    height: number,
    unsupported: KraUnsupportedImportState,
): ImportedRasterLayer {
    const pixelBytes = width * height * 4;
    if (unsupported.retainedBytes + pixelBytes > MAX_LAYER_STACK_BYTES) {
        throw new Error('La importación por capas KRA superaría el límite seguro de memoria. Abrilo aplanado.');
    }
    const pixels = new Uint8Array(pixelBytes);
    unsupported.retainedBytes += pixels.byteLength;
    return {
        kind: 'paint',
        name,
        visible,
        locked,
        opacity,
        blendMode,
        pixels,
        bounds: { x: 0, y: 0, width, height },
        isPlaceholder: true,
        children: [],
    };
}

function buildKraLayer(
    node: XmlNode,
    bytes: Uint8Array,
    archiveEntries: ReadonlyMap<string, number>,
    imageName: string,
    width: number,
    height: number,
    pixelSpec: KraPixelSpec,
    unsupported: KraUnsupportedImportState,
): ImportedRasterLayer | null {
    const type = (node.attributes.nodetype ?? '').toLowerCase();
    const name = node.attributes.name || 'Capa KRA';
    const visible = node.attributes.visible !== '0' && node.attributes.visible !== 'false';
    const locked = node.attributes.locked === '1';
    const opacityValue = Number(node.attributes.opacity ?? 255);
    const opacity = Math.max(0, Math.min(1, opacityValue > 1 ? opacityValue / 255 : opacityValue));
    const composite = node.attributes.compositeop ?? 'normal';
    const supportedComposites = ['normal', 'multiply', 'screen', 'overlay'];
    const blendMode = composite.includes('multiply') ? 'multiply' : composite.includes('screen') ? 'screen' : composite.includes('overlay') ? 'overlay' : 'normal';
    const nestedLayers = node.children.find((child) => child.name === 'layers');
    const childNodes = (nestedLayers?.children ?? node.children).filter((child) => child.name === 'layer');
    const unsupportedFeatures = node.children.filter((child) => ['mask', 'filter', 'effect'].includes(child.name));
    if (unsupportedFeatures.length > 0) {
        unsupported.count += unsupportedFeatures.length;
        unsupported.reasons.push(`${name}: contiene máscaras o efectos que no se pueden reconstruir como píxeles independientes`);
    }

    if (type === 'grouplayer') {
        if (!supportedComposites.includes(composite)) unsupported.count++;
        if (node.attributes.passthrough === '1') unsupported.count++;
        const children = childNodes
            .map((child) => buildKraLayer(child, bytes, archiveEntries, imageName, width, height, pixelSpec, unsupported))
            .filter((child): child is ImportedRasterLayer => child !== null)
            .reverse();
        return { kind: 'group', name, visible, locked, opacity, blendMode, children };
    }

    if (type === 'shapelayer') {
        return decodeKraVectorLayer(node, bytes, archiveEntries, imageName, width, height, unsupported);
    }

    if (type !== 'paintlayer') {
        unsupported.count++;
        unsupported.reasons.push(`${name}: tipo de nodo ${type || 'desconocido'} conservado como marcador`);
        const children = childNodes
            .map((child) => buildKraLayer(child, bytes, archiveEntries, imageName, width, height, pixelSpec, unsupported))
            .filter((child): child is ImportedRasterLayer => child !== null)
            .reverse();
        if (children.length > 0) return { kind: 'group', name, visible, locked, opacity, blendMode, children };
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }

    const layerColorSpace = node.attributes.colorspacename?.toUpperCase();
    const expectedColorSpace = pixelSpec.model === 'rgba' ? 'RGBA' : 'GRAYA';
    if (layerColorSpace && layerColorSpace !== expectedColorSpace) {
        unsupported.count++;
        unsupported.reasons.push(`${name}: espacio de color ${layerColorSpace} no compatible`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }
    if (!supportedComposites.includes(composite)) unsupported.count++;

    const filename = node.attributes.filename;
    if (!filename) {
        unsupported.count++;
        unsupported.reasons.push(`${name}: capa vacía sin archivo de píxeles`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }

    const layerPath = findKraEntryName(archiveEntries, imageName, filename);
    if (!layerPath) {
        unsupported.count++;
        unsupported.reasons.push(`${name}: no se encontró el archivo de píxeles ${filename}`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }

    const defaultPixelPath = findKraEntryName(archiveEntries, imageName, `${filename}.defaultpixel`);
    const selectedPaths = new Set([layerPath, ...(defaultPixelPath ? [defaultPixelPath] : [])]);
    const selectedEntryBytes = [...selectedPaths].reduce((total, path) => total + (archiveEntries.get(path) ?? 0), 0);
    const maxRetainedBytes = MAX_LAYER_IMPORT_PEAK_BYTES
        - bytes.byteLength
        - selectedEntryBytes
        - unsupported.retainedBytes
        - KRA_TILE_WORKING_BYTES;
    if (maxRetainedBytes <= 0) {
        throw new Error('La importación por capas KRA superaría el límite seguro de memoria de 512 MiB. Abrilo aplanado.');
    }

    let layerFiles: Record<string, Uint8Array>;
    try {
        layerFiles = extractKraEntries(bytes, selectedPaths);
    } catch {
        unsupported.count++;
        unsupported.reasons.push(`${name}: no se pudieron descomprimir los datos de píxeles de la capa`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }
    const layerFile = layerFiles[layerPath];
    if (!layerFile) {
        unsupported.count++;
        unsupported.reasons.push(`${name}: no se encontró el archivo de píxeles ${filename}`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }
    const defaultPixel = (defaultPixelPath ? layerFiles[defaultPixelPath] : undefined) ?? new Uint8Array(pixelSpec.pixelSize);
    const x = Number(node.attributes.x ?? 0);
    const y = Number(node.attributes.y ?? 0);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        unsupported.count++;
        unsupported.reasons.push(`${name}: posición de capa no válida`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }

    try {
        const pixelRegions = decodeKraLayerTiles(
            layerFile,
            width,
            height,
            x,
            y,
            defaultPixel,
            pixelSpec,
            maxRetainedBytes,
        );
        const outputBytes = pixelRegions.reduce((total, region) => total + region.pixels.byteLength, 0);
        unsupported.retainedBytes += outputBytes;
        return { kind: 'paint', name, visible, locked, opacity, blendMode, pixelRegions, children: [] };
    } catch (error) {
        if (error instanceof Error && error.message.includes('límite seguro de memoria')) throw error;
        unsupported.count++;
        const reason = error instanceof Error ? error.message : String(error);
        unsupported.reasons.push(`${name}: ${reason}`);
        return createKraPlaceholderLayer(name, visible, locked, opacity, blendMode, width, height, unsupported);
    }
}

/** Imports Krita paint/group layers for RGBA or GRAYA documents at 8 or 16 bits per channel. */
export function decodeKraLayerStack(bytes: Uint8Array): ImportedLayeredDocument {
    const archiveEntries = validateKraArchive(bytes);
    const metadataBytes = archiveEntries.get('maindoc.xml') ?? 0;
    const mimetypeBytes = archiveEntries.get('mimetype') ?? 0;
    if (metadataBytes > 32 * 1024 * 1024) throw new Error('El KRA contiene un maindoc.xml superior al límite de 32 MiB.');
    if (mimetypeBytes > 1024) throw new Error('El KRA contiene un archivo mimetype no válido.');
    let metadataFiles: Record<string, Uint8Array>;
    try {
        metadataFiles = extractKraEntries(bytes, new Set(['mimetype', 'maindoc.xml']));
    } catch {
        throw new Error('El archivo KRA no contiene un ZIP válido.');
    }
    if (new TextDecoder().decode(metadataFiles.mimetype ?? new Uint8Array()).trim() !== 'application/x-krita') throw new Error('El archivo ZIP no es un documento KRA válido.');
    let xmlBytes = metadataFiles['maindoc.xml'];
    if (!xmlBytes || xmlBytes.length > 32 * 1024 * 1024) throw new Error('El KRA no contiene un maindoc.xml válido.');
    let xml = new TextDecoder('utf-8', { fatal: true }).decode(xmlBytes);
    const root = parseKraXml(xml);
    metadataFiles = {};
    xmlBytes = new Uint8Array(0);
    xml = '';
    const findNode = (node: XmlNode, name: string): XmlNode | null => {
        if (node.name === name) return node;
        for (const child of node.children) { const match = findNode(child, name); if (match) return match; }
        return null;
    };
    const image = findNode(root, 'IMAGE');
    if (!image) throw new Error('El KRA no contiene un nodo IMAGE.');
    const width = Number(image.attributes.width);
    const height = Number(image.attributes.height);
    assertDimensions(width, height);
    const imageColorSpace = (image.attributes.colorspacename ?? 'RGBA').toUpperCase();
    const imageDepth = (image.attributes.depth ?? 'U8').toUpperCase();
    const model = imageColorSpace === 'RGBA' ? 'rgba' : imageColorSpace === 'GRAYA' ? 'graya' : null;
    const bytesPerChannel = imageDepth === 'U8' ? 1 : imageDepth === 'U16' ? 2 : null;
    if (!model || !bytesPerChannel) {
        throw new Error(`La importación por capas KRA admite RGBA/GRAYA de 8 o 16 bits; se encontró ${imageColorSpace} ${imageDepth}.`);
    }
    const pixelSpec: KraPixelSpec = {
        model,
        bytesPerChannel,
        pixelSize: ((model === 'rgba' ? 4 : 2) * bytesPerChannel) as KraPixelSpec['pixelSize'],
    };
    const imageName = image.attributes.name || '';
    const layersNode = image.children.find((child) => child.name === 'layers');
    if (!layersNode) return { width, height, layers: [], unsupportedLayers: 0, format: 'kra' };
    const countLayerNodes = (nodes: readonly XmlNode[]): number => nodes.reduce((count, node) => {
        if (node.name !== 'layer') return count + countLayerNodes(node.children);
        const nested = node.children.find((child) => child.name === 'layers');
        return count + 1 + countLayerNodes(nested?.children ?? node.children);
    }, 0);
    const layerNodeCount = countLayerNodes(layersNode.children);
    if (layerNodeCount > MAX_LAYERS) throw new Error(`El KRA supera el límite de ${MAX_LAYERS} capas importables.`);
    const unsupported = { count: 0, reasons: [] as string[], retainedBytes: 0 };
    const sourceNodes = layersNode.children.filter((child) => child.name === 'layer');
    const expectedLayerCount = countLayerNodes(sourceNodes);
    const layers = sourceNodes.map((node) => buildKraLayer(node, bytes, archiveEntries, imageName, width, height, pixelSpec, unsupported)).filter((node): node is ImportedRasterLayer => node !== null).reverse();
    const importedLayerCount = countImportedLayers(layers);
    if (expectedLayerCount > 0 && importedLayerCount === 0) {
        throw new Error(`El KRA declara ${expectedLayerCount} capas, pero no se pudo reconstruir el árbol desde maindoc.xml.`);
    }
    return { width, height, layers, unsupportedLayers: unsupported.count, unsupportedLayerDetails: unsupported.reasons, format: 'kra' };
}

/** Extracts a real embedded PDF section from an Illustrator .ai file. */
export function extractPdfCompatibleAiPayload(bytes: Uint8Array): Uint8Array | null {
    const pdfSignature = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const eofSignature = new Uint8Array([0x25, 0x25, 0x45, 0x4f, 0x46]);
    const findAll = (needle: Uint8Array, from: number): number[] => {
        const matches: number[] = [];
        let position = bytes.indexOf(needle[0], from);
        while (position >= 0 && position <= bytes.length - needle.length) {
            let matched = true;
            for (let index = 1; index < needle.length; index++) {
                if (bytes[position + index] !== needle[index]) {
                    matched = false;
                    break;
                }
            }
            if (matched) matches.push(position);
            position = bytes.indexOf(needle[0], position + 1);
        }
        return matches;
    };
    const containsAscii = (start: number, end: number, value: string): boolean => {
        const needle = new TextEncoder().encode(value);
        let position = bytes.indexOf(needle[0], start);
        while (position >= 0 && position + needle.length <= end) {
            let matched = true;
            for (let index = 1; index < needle.length; index++) {
                if (bytes[position + index] !== needle[index]) {
                    matched = false;
                    break;
                }
            }
            if (matched) return true;
            position = bytes.indexOf(needle[0], position + 1);
        }
        return false;
    };

    const starts = findAll(pdfSignature, 0);
    let bestCandidate: Uint8Array | null = null;
    for (const pdfStart of starts) {
        const eofPositions = findAll(eofSignature, pdfStart + pdfSignature.length);
        for (const eofPosition of eofPositions) {
            const eofEnd = eofPosition + eofSignature.length;
            const hasStartXref = containsAscii(pdfStart, eofEnd, 'startxref');
            const hasCatalog = containsAscii(pdfStart, eofEnd, '/Root')
                || containsAscii(pdfStart, eofEnd, '/Type /Catalog')
                || containsAscii(pdfStart, eofEnd, '/Type /XRef')
                || containsAscii(pdfStart, eofEnd, '/Type/XRef');
            const hasObjects = containsAscii(pdfStart, eofEnd, ' obj') || containsAscii(pdfStart, eofEnd, 'xref');
            if (!hasStartXref || !hasCatalog || !hasObjects) continue;
            const candidate = bytes.subarray(pdfStart, eofEnd);
            if (!bestCandidate || candidate.length > bestCandidate.length) bestCandidate = candidate;
        }
    }

    return bestCandidate;
}
