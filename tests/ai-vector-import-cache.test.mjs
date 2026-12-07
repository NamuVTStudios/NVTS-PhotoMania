import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const read = (path) => readFileSync(resolve(path), 'utf8');

const fileImportSource = read('packages/ui/src/app/AppFileFeatures.ts');
const vectorRendererSource = read('packages/vector/src/VectorCanvasRenderer.ts');
const aiRendererSource = read('packages/storage/src/AiPdfRenderer.ts');
const layerPanelSource = read('packages/ui/src/app/AppLayerPanelFeatures.ts');

test('AI imported vector layers include a compositor pixel cache and editable paths', () => {
    assert.match(fileImportSource, /importedPixels\.set\(id, rasterizeVectorShapes\(imported\.width, imported\.height, source\.vectorShapes\)\)/u);
    assert.match(fileImportSource, /pixels:\s*importedPixels/u);
    assert.match(fileImportSource, /vectorShapes:\s*\[\.\.\.source\.vectorShapes\]/u);
});

test('shared vector rasterizer creates a bounded canvas preview without discarding vector shapes', () => {
    assert.match(vectorRendererSource, /export function rasterizeVectorShapes\(/u);
    assert.match(vectorRendererSource, /width \* height > 64_000_000/u);
    assert.match(vectorRendererSource, /renderVectorShape\(context, shape\)/u);
    assert.match(vectorRendererSource, /context\.getImageData\(0, 0, width, height\)/u);
});

test('AI import preserves unsupported PDF objects in a separate raster layer', () => {
    assert.match(aiRendererSource, /rasterizeSvgRemainder\(rasterRemainder, documentWidth, documentHeight\)/u);
    assert.match(aiRendererSource, /unsupportedPreview\?: DecodedRasterImage \| null/u);
    assert.match(aiRendererSource, /Keep definition geometry in the raster clone/u);
    assert.match(aiRendererSource, /filter !== 'none'/u);
    assert.match(fileImportSource, /elementos PDF rasterizados/u);
    assert.match(fileImportSource, /unsupportedPreview\?\.pixels\.length/u);
    assert.match(fileImportSource, /unsupportedLayers: imported\.unsupportedElements/u);
    assert.match(layerPanelSource, /createAiRasterSupportLayer\(source\.file, aiImport\.unsupportedPreview\)/u);
    assert.match(layerPanelSource, /elementos PDF adicionales se conservaron en una capa rasterizada separada/u);
});
