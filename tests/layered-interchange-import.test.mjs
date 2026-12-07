import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createViteTestServer } from './helpers/vite-test-server.mjs';

let vite;
let decodePsdLayerStack;
let decodeKraLayerStack;
let extractPdfCompatibleAiPayload;

before(async () => {
    vite = await createViteTestServer();
    ({ decodePsdLayerStack, decodeKraLayerStack, extractPdfCompatibleAiPayload } = await vite.ssrLoadModule('/packages/storage/src/LayeredInterchangeFormats.ts'));
});

after(async () => {
    await vite?.close();
});

const concat = (chunks) => {
    const output = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.length;
    }
    return output;
};
const u16 = (value) => {
    const output = new Uint8Array(2);
    new DataView(output.buffer).setUint16(0, value, false);
    return output;
};
const i16 = (value) => {
    const output = new Uint8Array(2);
    new DataView(output.buffer).setInt16(0, value, false);
    return output;
};
const u32 = (value) => {
    const output = new Uint8Array(4);
    new DataView(output.buffer).setUint32(0, value, false);
    return output;
};
const i32 = (value) => {
    const output = new Uint8Array(4);
    new DataView(output.buffer).setInt32(0, value, false);
    return output;
};
const text = (value) => new TextEncoder().encode(value);

function psdUnicodeBlock(name) {
    const bytes = [];
    for (let index = 0; index < name.length; index++) {
        const code = name.charCodeAt(index);
        bytes.push((code >> 8) & 0xff, code & 0xff);
    }
    const data = concat([u32(name.length), Uint8Array.from(bytes), new Uint8Array([0, 0])]);
    return concat([text('8BIM'), text('luni'), u32(data.length), data]);
}

function psdSectionBlock(section) {
    const data = u32(section);
    return concat([text('8BIM'), text('lsct'), u32(data.length), data]);
}

function psdRecord(name, channels, extras = [], visible = true, bounds = { top: 0, left: 0, bottom: 1, right: 1 }) {
    const encodedName = text(name);
    const pascalLength = 1 + encodedName.length;
    const pascal = new Uint8Array(Math.ceil(pascalLength / 4) * 4);
    pascal[0] = encodedName.length;
    pascal.set(encodedName, 1);
    const extra = concat([u32(0), u32(0), pascal, ...extras]);
    const channelInfo = channels.map((id) => concat([i16(id), u32(3)]));
    return concat([
        i32(bounds.top), i32(bounds.left), i32(bounds.bottom), i32(bounds.right), u16(channels.length),
        ...channelInfo,
        text('8BIM'), text('norm'), new Uint8Array([255, 0, visible ? 0 : 2, 0]), u32(extra.length), extra,
    ]);
}

function psdLayer(name, rgba, options = {}) {
    const extras = [];
    if (options.unicodeName) extras.push(psdUnicodeBlock(options.unicodeName));
    if (options.section !== undefined) extras.push(psdSectionBlock(options.section));
    const record = psdRecord(name, [0, 1, 2, -1], extras, options.visible ?? true, options.bounds);
    const channelData = rgba.map((channel) => Uint8Array.from([0, 0, channel]));
    return { record, channelData };
}

function psdGroupMarker(name, section, unicodeName = name) {
    return psdRecord(name, [], [psdUnicodeBlock(unicodeName), psdSectionBlock(section)]);
}

function buildPsd(layers, dimensions = { width: 1, height: 1 }) {
    const records = concat(layers.map((layer) => layer.record));
    const channels = concat(layers.flatMap((layer) => layer.channelData));
    let info = concat([i16(layers.length), records, channels]);
    if (info.length & 1) info = concat([info, new Uint8Array([0])]);
    const mask = concat([u32(info.length), info, u32(0)]);
    const header = new Uint8Array(26);
    header.set(text('8BPS'));
    const view = new DataView(header.buffer);
    view.setUint16(4, 1, false);
    view.setUint16(12, 3, false);
    view.setUint32(14, dimensions.height, false);
    view.setUint32(18, dimensions.width, false);
    view.setUint16(22, 8, false);
    view.setUint16(24, 3, false);
    return concat([header, u32(0), u32(0), u32(mask.length), mask]);
}

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function createStoredZip(entries) {
    const locals = [];
    const centrals = [];
    let localOffset = 0;
    for (const [name, value] of entries) {
        const nameBytes = text(name);
        const data = value instanceof Uint8Array ? value : text(value);
        const crc = crc32(data);
        const local = new Uint8Array(30 + nameBytes.length + data.length);
        const localView = new DataView(local.buffer);
        localView.setUint32(0, 0x04034b50, true);
        localView.setUint16(4, 20, true);
        localView.setUint32(14, crc, true);
        localView.setUint32(18, data.length, true);
        localView.setUint32(22, data.length, true);
        localView.setUint16(26, nameBytes.length, true);
        local.set(nameBytes, 30);
        local.set(data, 30 + nameBytes.length);
        locals.push(local);
        const central = new Uint8Array(46 + nameBytes.length);
        const centralView = new DataView(central.buffer);
        centralView.setUint32(0, 0x02014b50, true);
        centralView.setUint16(4, 20, true);
        centralView.setUint16(6, 20, true);
        centralView.setUint32(16, crc, true);
        centralView.setUint32(20, data.length, true);
        centralView.setUint32(24, data.length, true);
        centralView.setUint16(28, nameBytes.length, true);
        centralView.setUint32(42, localOffset, true);
        central.set(nameBytes, 46);
        centrals.push(central);
        localOffset += local.length;
    }
    const centralSize = centrals.reduce((sum, item) => sum + item.length, 0);
    const end = new Uint8Array(22);
    const endView = new DataView(end.buffer);
    endView.setUint32(0, 0x06054b50, true);
    endView.setUint16(8, entries.length, true);
    endView.setUint16(10, entries.length, true);
    endView.setUint32(12, centralSize, true);
    endView.setUint32(16, localOffset, true);
    return concat([...locals, ...centrals, end]);
}

function createKraTile(blue, green, red, alpha, compressed = false) {
    const rawBgra = [];
    for (let index = 0; index < blue.length; index++) {
        rawBgra.push(blue[index], green[index], red[index], alpha[index]);
    }
    if (!compressed) {
        const raw = Uint8Array.from(rawBgra);
        return concat([text(`VERSION 2\nTILEWIDTH 2\nTILEHEIGHT 1\nPIXELSIZE 4\nDATA 1\n0,0,LZF,${raw.length + 1}\n`), new Uint8Array([0]), raw]);
    }
    const planar = concat([Uint8Array.from(blue), Uint8Array.from(green), Uint8Array.from(red), Uint8Array.from(alpha)]);
    const literalLzf = concat([new Uint8Array([planar.length - 1]), planar]);
    return concat([text(`VERSION 2\nTILEWIDTH 2\nTILEHEIGHT 1\nPIXELSIZE 4\nDATA 1\n0,0,LZF,${literalLzf.length + 1}\n`), new Uint8Array([1]), literalLzf]);
}

function createKra() {
    const topLayer = createKraTile([0, 0], [0, 255], [255, 0], [255, 255], true);
    const bottomLayer = createKraTile([255, 0], [0, 255], [0, 0], [255, 255]);
    const xml = '<!DOCTYPE DOC SYSTEM "https://example.invalid/krita.dtd" [<!ENTITY external SYSTEM "file:///etc/passwd">]><DOC><IMAGE name="Demo" width="2" height="1" colorspacename="RGBA" depth="U8"><layers><layer nodetype="grouplayer" name="Illustration" opacity="255" visible="1"><layers><layer nodetype="paintlayer" name="Top green" filename="layer2" x="0" y="0" opacity="255" visible="1" colorspacename="RGBA"/><layer nodetype="paintlayer" name="Bottom blue" filename="layer1" x="0" y="0" opacity="255" visible="1" colorspacename="RGBA"/></layers></layer></layers></IMAGE></DOC>';
    return createStoredZip([
        ['mimetype', 'application/x-krita'],
        ['maindoc.xml', xml],
        ['Demo/layers/layer1', bottomLayer],
        ['Demo/layers/layer1.defaultpixel', Uint8Array.from([0, 0, 0, 0])],
        ['Demo/layers/layer2', topLayer],
        ['Demo/layers/layer2.defaultpixel', Uint8Array.from([0, 0, 0, 0])],
    ]);
}


function createKra16Bit() {
    const raw = Uint8Array.from([0x00, 0x80, 0x00, 0x40, 0x00, 0xff, 0x00, 0xff]);
    const tile = concat([text('VERSION 2\nTILEWIDTH 1\nTILEHEIGHT 1\nPIXELSIZE 8\nDATA 1\n0,0,LZF,9\n'), new Uint8Array([0]), raw]);
    const xml = '<!DOCTYPE DOC PUBLIC "-//KDE//DTD Krita Document 1.0//EN" "http://www.koffice.org/standards/krita.dtd"><DOC><IMAGE name="Demo16" width="1" height="1" colorspacename="RGBA" depth="U16"><layers><layer nodetype="paintlayer" name="16-bit paint" filename="layer0" x="0" y="0" opacity="255" visible="1" colorspacename="RGBA"/></layers></IMAGE></DOC>';
    return createStoredZip([
        ['mimetype', 'application/x-krita'],
        ['maindoc.xml', xml],
        ['Demo16/layers/layer0', tile],
        ['Demo16/layers/layer0.defaultpixel', new Uint8Array(8)],
    ]);
}


function createKraSparseTile() {
    const first = Uint8Array.from([0, 0, 255, 255, 0, 255, 0, 255]);
    const second = Uint8Array.from([255, 0, 0, 255, 255, 255, 255, 255]);
    return concat([
        text('VERSION 2\nTILEWIDTH 2\nTILEHEIGHT 1\nPIXELSIZE 4\nDATA 2\n'),
        text(`0,0,LZF,${first.length + 1}\n`),
        new Uint8Array([0]),
        first,
        text(`8190,8191,LZF,${second.length + 1}\n`),
        new Uint8Array([0]),
        second,
    ]);
}

function createSparseKra(layerCount = 96, extraEntries = []) {
    const entries = [
        ['mimetype', 'application/x-krita'],
    ];
    const layers = [];
    for (let index = 0; index < layerCount; index++) {
        const filename = `sparse-${index}`;
        layers.push(`<layer nodetype="paintlayer" name="Sparse ${index + 1}" filename="${filename}" x="0" y="0" opacity="255" visible="1" colorspacename="RGBA"/>`);
        entries.push([`Sparse/layers/${filename}`, createKraSparseTile()]);
        entries.push([`Sparse/layers/${filename}.defaultpixel`, new Uint8Array([0, 0, 0, 0])]);
    }
    const xml = `<DOC><IMAGE name="Sparse" width="8192" height="8192" colorspacename="RGBA" depth="U8"><layers>${layers.join('')}</layers></IMAGE></DOC>`;
    entries.splice(1, 0, ['maindoc.xml', xml]);
    entries.push(...extraEntries);
    return createStoredZip(entries);
}

function setCentralEntryExpandedSize(zip, entryName, expandedSize) {
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const searchStart = Math.max(0, zip.length - 65_557);
    let endRecord = -1;
    for (let offset = zip.length - 22; offset >= searchStart; offset--) {
        if (view.getUint32(offset, true) === 0x06054b50) {
            endRecord = offset;
            break;
        }
    }
    assert.ok(endRecord >= 0, 'expected a ZIP end record');
    const count = view.getUint16(endRecord + 10, true);
    let offset = view.getUint32(endRecord + 16, true);
    let matchingOffset = -1;
    for (let index = 0; index < count; index++) {
        assert.equal(view.getUint32(offset, true), 0x02014b50);
        const nameLength = view.getUint16(offset + 28, true);
        const extraLength = view.getUint16(offset + 30, true);
        const commentLength = view.getUint16(offset + 32, true);
        const name = new TextDecoder().decode(zip.subarray(offset + 46, offset + 46 + nameLength));
        if (name === entryName) matchingOffset = offset;
        offset += 46 + nameLength + extraLength + commentLength;
    }
    assert.ok(matchingOffset >= 0, `missing ZIP entry ${entryName}`);
    view.setUint32(matchingOffset + 24, expandedSize, true);
}

function createKraWithVectorLayer() {
    const bottomLayer = createKraTile([255, 0], [0, 255], [0, 0], [255, 255]);
    const xml = '<!DOCTYPE DOC PUBLIC "-//KDE//DTD Krita Document 1.0//EN" "http://www.koffice.org/standards/krita.dtd"><DOC><IMAGE name="Demo" width="2" height="1" colorspacename="RGBA" depth="U8"><layers><layer nodetype="grouplayer" name="Illustration" opacity="255" visible="1"><layers><layer nodetype="shapelayer" name="Vector object" opacity="255" visible="1"/><layer nodetype="paintlayer" name="Paint object" filename="layer1" x="0" y="0" opacity="255" visible="1" colorspacename="RGBA"/></layers></layer></layers></IMAGE></DOC>';
    return createStoredZip([
        ['mimetype', 'application/x-krita'],
        ['maindoc.xml', xml],
        ['Demo/layers/layer1', bottomLayer],
        ['Demo/layers/layer1.defaultpixel', Uint8Array.from([0, 0, 0, 0])],
    ]);
}

function createKraWithSvgVectorLayer(svg) {
    const xml = '<DOC><IMAGE name="Demo" width="128" height="64" colorspacename="RGBA" depth="U8"><layers><layer nodetype="shapelayer" name="Vector artwork" filename="layer2" opacity="255" visible="1" x="0" y="0" compositeop="normal"/></layers></IMAGE></DOC>';
    return createStoredZip([
        ['mimetype', 'application/x-krita'],
        ['maindoc.xml', xml],
        ['Demo/layers/layer2.shapelayer/content.svg', svg],
    ]);
}

test('PSD layer order is retained, including nested group contents', () => {
    const decoded = decodePsdLayerStack(buildPsd([
        psdLayer('Foreground', [240, 220, 30, 255]),
        { record: psdGroupMarker('</Layer group>', 3), channelData: [] },
        psdLayer('Upper child', [180, 90, 40, 255]),
        psdLayer('Lower child', [20, 80, 140, 255]),
        { record: psdGroupMarker('Group placeholder', 1, 'Ilustración Ñ 🚀'), channelData: [] },
        psdLayer('Background', [12, 18, 24, 255]),
    ]));
    assert.deepEqual(decoded.layers.map((layer) => layer.name), ['Foreground', 'Ilustración Ñ 🚀', 'Background']);
    assert.deepEqual(decoded.layers[1].children.map((layer) => layer.name), ['Upper child', 'Lower child']);
});

test('PSD nested groups retain hierarchy and source order', () => {
    const decoded = decodePsdLayerStack(buildPsd([
        psdLayer('Foreground', [240, 220, 30, 255]),
        { record: psdGroupMarker('Outer opening', 3), channelData: [] },
        psdLayer('Outer top', [180, 90, 40, 255]),
        { record: psdGroupMarker('Inner opening', 3), channelData: [] },
        psdLayer('Inner top', [80, 90, 100, 255]),
        psdLayer('Inner bottom', [20, 30, 40, 255]),
        { record: psdGroupMarker('Inner close', 1, 'Inner group'), channelData: [] },
        psdLayer('Outer bottom', [40, 50, 60, 255]),
        { record: psdGroupMarker('Outer close', 1, 'Outer group'), channelData: [] },
        psdLayer('Background', [12, 18, 24, 255]),
    ]));
    assert.deepEqual(decoded.layers.map((layer) => layer.name), ['Foreground', 'Outer group', 'Background']);
    assert.deepEqual(decoded.layers[1].children.map((layer) => layer.name), ['Outer top', 'Inner group', 'Outer bottom']);
    assert.deepEqual(decoded.layers[1].children[1].children.map((layer) => layer.name), ['Inner top', 'Inner bottom']);
});


test('PSD memory estimation uses clipped layer bounds instead of allocating the full canvas per layer', () => {
    const dimensions = { width: 8192, height: 8192 };
    const layers = Array.from({ length: 96 }, (_, index) => psdLayer(`Small layer ${index + 1}`, [index, 40, 80, 255], {
        bounds: { top: index * 2, left: index * 2, bottom: index * 2 + 1, right: index * 2 + 1 },
    }));
    const decoded = decodePsdLayerStack(buildPsd(layers, dimensions));
    assert.equal(decoded.width, dimensions.width);
    assert.equal(decoded.height, dimensions.height);
    assert.equal(decoded.layers.length, layers.length);
    assert.deepEqual(decoded.layers[95].bounds, { x: 190, y: 190, width: 1, height: 1 });
    assert.equal(decoded.layers[95].pixels.length, 4);
});

test('PSD regular section type zero remains a layer and hidden flag is respected', () => {
    const decoded = decodePsdLayerStack(buildPsd([
        psdLayer('Hidden ordinary', [20, 40, 60, 255], { section: 0, visible: false }),
    ]));
    assert.equal(decoded.layers.length, 1);
    assert.equal(decoded.layers[0].kind, 'paint');
    assert.equal(decoded.layers[0].visible, false);
});

test('KRA memory estimation uses actual tile bounds instead of allocating the full canvas per layer', () => {
    const decoded = decodeKraLayerStack(createSparseKra(96));
    assert.equal(decoded.width, 8192);
    assert.equal(decoded.height, 8192);
    assert.equal(decoded.layers.length, 96);
    assert.equal(decoded.layers[0].pixelRegions.length, 2);
    assert.deepEqual(decoded.layers[0].pixelRegions.map(({ x, y, width, height }) => ({ x, y, width, height })), [
        { x: 0, y: 0, width: 2, height: 1 },
        { x: 8190, y: 8191, width: 2, height: 1 },
    ]);
    assert.equal(decoded.layers[0].pixelRegions[0].pixels.length, 8);
    assert.equal(decoded.layers[0].pixelRegions[1].pixels.length, 8);
    assert.equal(decoded.layers[95].pixelRegions.length, 2);
});

test('KRA skips unrelated archive entries instead of expanding the whole document into memory', () => {
    const archive = createSparseKra(1, [['unused/large-preview.bin', text('ignored')]]);
    setCentralEntryExpandedSize(archive, 'unused/large-preview.bin', 400 * 1024 * 1024);
    const decoded = decodeKraLayerStack(archive);
    assert.equal(decoded.layers.length, 1);
    assert.equal(decoded.layers[0].name, 'Sparse 1');
    assert.equal(decoded.layers[0].pixelRegions.length, 2);
});

test('KRA validates the layer-tree XML size before expanding it', () => {
    const archive = createSparseKra(1);
    setCentralEntryExpandedSize(archive, 'maindoc.xml', 33 * 1024 * 1024);
    assert.throws(() => decodeKraLayerStack(archive), /maindoc.xml superior al límite de 32 MiB/);
});

test('KRA ignores external DOCTYPE declarations without loading or resolving them', () => {
    const decoded = decodeKraLayerStack(createKra());
    assert.equal(decoded.layers.length, 1);
    assert.equal(decoded.layers[0].name, 'Illustration');
});

test('KRA preserves groups and converts both raw BGRA and compressed planar BGRA tiles', () => {
    const decoded = decodeKraLayerStack(createKra());
    assert.equal(decoded.layers.length, 1);
    assert.equal(decoded.layers[0].kind, 'group');
    assert.equal(decoded.layers[0].name, 'Illustration');
    assert.deepEqual(decoded.layers[0].children.map((layer) => layer.name), ['Bottom blue', 'Top green']);
    assert.deepEqual([...decoded.layers[0].children[0].pixelRegions[0].pixels], [0, 0, 255, 255, 0, 255, 0, 255]);
    assert.deepEqual([...decoded.layers[0].children[1].pixelRegions[0].pixels], [255, 0, 0, 255, 0, 255, 0, 255]);
});

test('KRA preserves the layer tree when unsupported vector nodes are present', () => {
    const decoded = decodeKraLayerStack(createKraWithVectorLayer());
    const group = decoded.layers[0];
    assert.equal(group.kind, 'group');
    assert.deepEqual(group.children.map((layer) => layer.name), ['Paint object', 'Vector object']);
    assert.equal(group.children[1].kind, 'paint');
    assert.equal(group.children[1].pixels.length, 8);
    assert.ok(decoded.unsupportedLayers > 0);
});

test('KRA converts a supported SVG ellipse layer into editable vector geometry', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="15.36pt" height="7.68pt" viewBox="0 0 15.36 7.68"><defs/><ellipse transform="translate(2.52, 1.08)" rx="1.56" ry="1.56" cx="1.56" cy="1.56" fill="none" stroke="#000000" stroke-width="0.6" stroke-linecap="square" stroke-linejoin="bevel"/></svg>';
    const decoded = decodeKraLayerStack(createKraWithSvgVectorLayer(svg));
    const layer = decoded.layers[0];
    assert.equal(layer.name, 'Vector artwork');
    assert.equal(layer.kind, 'vector');
    assert.equal(layer.vectorShapes.length, 1);
    assert.equal(layer.vectorShapes[0].kind, 'ellipse');
    for (const [actual, expected] of [[layer.vectorShapes[0].x, 21], [layer.vectorShapes[0].y, 9], [layer.vectorShapes[0].width, 26], [layer.vectorShapes[0].height, 26]]) {
        assert.ok(Math.abs(actual - expected) < 1e-8, `expected ${expected}, received ${actual}`);
    }
    assert.equal(layer.vectorShapes[0].fillEnabled, false);
    assert.equal(layer.vectorShapes[0].strokeColor, '#000000');
});

test('KRA retains unsupported SVG artwork for isolated rasterization and strips active content', () => {
    const svg = '<!DOCTYPE svg SYSTEM "https://invalid.example/svg.dtd"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 64"><script>throw new Error()</script><path d="M 4 4 L 32 4 L 32 32 Z" fill="#ff0000"/><image href="https://invalid.example/image.png"/></svg>';
    const decoded = decodeKraLayerStack(createKraWithSvgVectorLayer(svg));
    const layer = decoded.layers[0];
    assert.equal(layer.kind, 'paint');
    assert.match(layer.vectorSvg, /<path\b/u);
    assert.doesNotMatch(layer.vectorSvg, /script|invalid\.example|DOCTYPE/u);
    assert.ok(decoded.unsupportedLayers > 0);
});

test('KRA imports 16-bit RGBA tiles into the 8-bit PhotoMania layer buffer', () => {
    const decoded = decodeKraLayerStack(createKra16Bit());
    assert.equal(decoded.layers.length, 1);
    assert.deepEqual([...decoded.layers[0].pixelRegions[0].pixels], [255, 64, 128, 255]);
});

test('AI embedded PDF extraction ignores native preamble and chooses a complete PDF payload', () => {
    const pdf = text('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n');
    const bytes = concat([text('%!PS-Adobe-3.0\n%Illustrator\n'), new Uint8Array(1024), pdf, text('\n%!PS native trailer')]);
    const extracted = extractPdfCompatibleAiPayload(bytes);
    assert.ok(extracted);
    assert.equal(new TextDecoder().decode(extracted.slice(0, 8)), '%PDF-1.7');
    assert.equal(new TextDecoder().decode(extracted.slice(-5)), '%%EOF');
    assert.equal(extractPdfCompatibleAiPayload(text('%!PS-Adobe-3.0 without PDF data')), null);
});
