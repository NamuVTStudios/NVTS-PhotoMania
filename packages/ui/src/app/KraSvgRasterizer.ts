const MAX_KRA_SVG_PIXELS = 64_000_000;
const MAX_KRA_SVG_BYTES = 8 * 1024 * 1024;

async function createSvgImage(svg: string): Promise<ImageBitmap | HTMLImageElement> {
    const source = new Blob([svg], { type: 'image/svg+xml' });
    if (typeof createImageBitmap === 'function') {
        try { return await createImageBitmap(source); }
        catch { /* Safari and embedded WebViews may not decode SVG in createImageBitmap. */ }
    }
    const url = URL.createObjectURL(source);
    try {
        const image = new Image();
        image.src = url;
        await image.decode();
        return image;
    } finally {
        URL.revokeObjectURL(url);
    }
}

function assertKraSvgLimits(svg: string, width: number, height: number): void {
    const byteLength = new TextEncoder().encode(svg).byteLength;
    if (byteLength > MAX_KRA_SVG_BYTES) throw new Error('El SVG de una capa KRA supera el límite seguro de 8 MiB.');
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > MAX_KRA_SVG_PIXELS) {
        throw new Error('La rasterización de una capa vectorial KRA supera el límite seguro de 64 millones de píxeles.');
    }
}

export async function rasterizeKraSvg(svg: string, width: number, height: number): Promise<Uint8Array> {
    assertKraSvgLimits(svg, width, height);
    const image = await createSvgImage(svg);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('No se pudo preparar la rasterización de la capa vectorial KRA.');
    try {
        context.drawImage(image, 0, 0, width, height);
        return new Uint8Array(context.getImageData(0, 0, width, height).data);
    } finally {
        if ('close' in image && typeof image.close === 'function') image.close();
    }
}
