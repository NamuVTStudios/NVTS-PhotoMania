import { getVectorShapeCenter, type VectorKind, type VectorShape } from '@nvts/shared';

type PaintOptions = { fill: boolean; stroke: boolean; strokeWidth: number };
type PathPainter = (close?: boolean) => void;
type VectorPoint = NonNullable<VectorShape['points']>[number];
type GeometryRenderer = (ctx: CanvasRenderingContext2D, shape: VectorShape, paint: PaintOptions, finish: PathPainter) => void;

const UNFILLED_KINDS = new Set<VectorKind>(['line', 'polyline', 'bezier', 'freehand', 'spiral']);

const GEOMETRY_RENDERERS: Record<VectorKind, GeometryRenderer> = {
    rectangle: (ctx, shape, _paint, finish) => { ctx.beginPath(); ctx.rect(shape.x, shape.y, shape.width, shape.height); finish(); },
    'rounded-rectangle': drawRoundedRectangle,
    ellipse: (ctx, shape, _paint, finish) => {
        ctx.beginPath();
        ctx.ellipse(shape.x + shape.width / 2, shape.y + shape.height / 2, Math.abs(shape.width / 2), Math.abs(shape.height / 2), 0, 0, Math.PI * 2);
        finish();
    },
    line: (ctx, shape, _paint, finish) => {
        const points = shape.points;
        const start = points?.[0] ?? { x: shape.x, y: shape.y };
        const end = points?.[1] ?? { x: shape.x + shape.width, y: shape.y + shape.height };
        ctx.beginPath(); ctx.moveTo(start.x, start.y); ctx.lineTo(end.x, end.y); finish(false);
    },
    polygon: drawPath,
    polyline: drawPath,
    bezier: drawPath,
    freehand: drawPath,
    star: drawStar,
    spiral: drawSpiral,
    text: drawText,
    'speech-bubble': drawSpeechBubble,
    flash: drawFlash,
};

export function renderVectorShape(ctx: CanvasRenderingContext2D, shape: VectorShape): void {
    const paint = getPaintOptions(shape);
    ctx.save();
    applyShapeStyles(ctx, shape);
    GEOMETRY_RENDERERS[shape.kind](ctx, shape, paint, (close = true) => finishPath(ctx, paint, close));
    ctx.restore();
}

function getPaintOptions(shape: VectorShape): PaintOptions {
    return {
        fill: shape.fillEnabled ?? !UNFILLED_KINDS.has(shape.kind),
        stroke: shape.strokeEnabled ?? UNFILLED_KINDS.has(shape.kind),
        strokeWidth: shape.strokeWidth,
    };
}

function applyShapeStyles(ctx: CanvasRenderingContext2D, shape: VectorShape): void {
    const center = getVectorShapeCenter(shape);
    const centerX = center.x;
    const centerY = center.y;
    ctx.globalAlpha = Math.max(0, Math.min(1, shape.opacity));
    ctx.translate(centerX, centerY);
    ctx.rotate(((shape.rotation ?? 0) * Math.PI) / 180);
    ctx.translate(-centerX, -centerY);
    ctx.fillStyle = shape.fillColor ?? shape.color ?? '#e03030';
    ctx.strokeStyle = shape.strokeColor ?? shape.color ?? '#e03030';
    ctx.lineWidth = Math.max(0, shape.strokeWidth);
    ctx.lineCap = shape.lineCap ?? 'round';
    ctx.lineJoin = shape.lineJoin ?? 'round';
    ctx.setLineDash(getLineDash(shape));
}

function getLineDash(shape: VectorShape): number[] {
    const width = shape.strokeWidth;
    const dashPatterns = {
        solid: () => [],
        dash: () => [Math.max(4, width * 3), Math.max(3, width * 2)],
        dot: () => [1, Math.max(3, width * 2)],
    };
    return dashPatterns[shape.strokeDash ?? 'solid']();
}

function finishPath(ctx: CanvasRenderingContext2D, paint: PaintOptions, close: boolean): void {
    if (close) ctx.closePath();
    if (paint.fill) ctx.fill();
    if (paint.stroke && paint.strokeWidth > 0) ctx.stroke();
}

function drawRoundedRectangle(ctx: CanvasRenderingContext2D, shape: VectorShape, _paint: PaintOptions, finish: PathPainter): void {
    const { x, y, width, height } = shape;
    const radius = Math.max(0, Math.min(shape.cornerRadius ?? 20, Math.abs(width) / 2, Math.abs(height) / 2));
    ctx.beginPath();
    ctx.moveTo(x + radius, y); ctx.lineTo(x + width - radius, y); ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
    ctx.lineTo(x + width, y + height - radius); ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
    ctx.lineTo(x + radius, y + height); ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
    ctx.lineTo(x, y + radius); ctx.quadraticCurveTo(x, y, x + radius, y); finish();
}

function drawPath(ctx: CanvasRenderingContext2D, shape: VectorShape, _paint: PaintOptions, finish: PathPainter): void {
    const points = getPathPoints(shape);
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let index = 1; index < points.length; index++) drawPathSegment(ctx, shape, points[index - 1], points[index]);
    finish(shape.kind === 'polygon');
}

function getPathPoints(shape: VectorShape): VectorPoint[] {
    if (shape.points?.length) return shape.points;
    return [{ x: shape.x, y: shape.y }, { x: shape.x + shape.width, y: shape.y + shape.height }];
}

function drawPathSegment(ctx: CanvasRenderingContext2D, shape: VectorShape, previous: VectorPoint, next: VectorPoint): void {
    const hasBezierHandles = previous.outX !== undefined || next.inX !== undefined;
    if (shape.kind !== 'bezier' || !hasBezierHandles) { ctx.lineTo(next.x, next.y); return; }
    ctx.bezierCurveTo(previous.outX ?? previous.x, previous.outY ?? previous.y, next.inX ?? next.x, next.inY ?? next.y, next.x, next.y);
}

function drawStar(ctx: CanvasRenderingContext2D, shape: VectorShape, _paint: PaintOptions, finish: PathPainter): void {
    const spikes = Math.max(3, Math.min(64, Math.round(shape.starPoints ?? 5)));
    const outer = Math.min(Math.abs(shape.width), Math.abs(shape.height)) / 2;
    drawPolarPath(ctx, shape, spikes * 2, (index) => index % 2 === 0 ? outer : outer * 0.44, (index) => Math.PI * index / spikes - Math.PI / 2);
    finish();
}

function drawSpeechBubble(ctx: CanvasRenderingContext2D, shape: VectorShape, _paint: PaintOptions, finish: PathPainter): void {
    const { x, y, width, height } = shape;
    const radius = Math.min(Math.max(8, shape.cornerRadius ?? 18), Math.abs(width) / 4, Math.abs(height) / 4);
    const tailX = x + width * 0.32;
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + width - radius, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
    ctx.lineTo(x + width, y + height - radius);
    ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
    ctx.lineTo(tailX + width * 0.05, y + height);
    ctx.lineTo(tailX - width * 0.04, y + height + Math.max(8, height * 0.2));
    ctx.lineTo(tailX - width * 0.02, y + height);
    ctx.lineTo(x + radius, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    finish();
}

function drawFlash(ctx: CanvasRenderingContext2D, shape: VectorShape, _paint: PaintOptions, finish: PathPainter): void {
    const spikes = Math.max(8, Math.min(40, Math.round(shape.starPoints ?? 12)));
    const outer = Math.min(Math.abs(shape.width), Math.abs(shape.height)) / 2;
    const inner = outer * 0.48;
    drawPolarPath(ctx, shape, spikes * 2, (index) => index % 2 === 0 ? outer : inner,
        (index) => Math.PI * index / spikes - Math.PI / 2);
    finish();
}

function drawSpiral(ctx: CanvasRenderingContext2D, shape: VectorShape, _paint: PaintOptions, finish: PathPainter): void {
    const radius = Math.min(Math.abs(shape.width), Math.abs(shape.height)) / 2;
    ctx.beginPath();
    for (let index = 0; index <= 360; index++) drawSpiralPoint(ctx, shape, radius, index);
    finish(false);
}

function drawSpiralPoint(ctx: CanvasRenderingContext2D, shape: VectorShape, radius: number, index: number): void {
    const progress = index / 360;
    const angle = progress * Math.PI * 9;
    const distance = radius * progress;
    const x = shape.x + shape.width / 2 + Math.cos(angle) * distance;
    const y = shape.y + shape.height / 2 + Math.sin(angle) * distance;
    appendPathPoint(ctx, index, x, y);
}

function appendPathPoint(ctx: CanvasRenderingContext2D, index: number, x: number, y: number): void {
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
}

function drawPolarPath(ctx: CanvasRenderingContext2D, shape: VectorShape, count: number, getRadius: (index: number) => number, getAngle: (index: number) => number): void {
    ctx.beginPath();
    for (let index = 0; index < count; index++) drawPolarPathPoint(ctx, shape, index, getRadius, getAngle);
}

function drawPolarPathPoint(
    ctx: CanvasRenderingContext2D, shape: VectorShape, index: number,
    getRadius: (index: number) => number, getAngle: (index: number) => number,
): void {
    const radius = getRadius(index);
    const angle = getAngle(index);
    const x = shape.x + shape.width / 2 + Math.cos(angle) * radius;
    const y = shape.y + shape.height / 2 + Math.sin(angle) * radius;
    appendPathPoint(ctx, index, x, y);
}

function getAlignedTextX(left: number, width: number, alignment: VectorShape['textAlign']): number {
    if (alignment === 'center') return left + width / 2;
    if (alignment === 'right') return left + width;
    return left;
}

function drawText(ctx: CanvasRenderingContext2D, shape: VectorShape, paint: PaintOptions): void {
    ctx.font = `${shape.fontStyle ?? 'normal'} ${shape.fontWeight ?? 'normal'} ${Math.max(1, shape.fontSize ?? 64)}px ${shape.fontFamily ?? 'Arial'}`;
    ctx.textAlign = shape.textAlign ?? 'left';
    ctx.textBaseline = 'top';
    const text = shape.text ?? 'Texto vectorial';
    const width = Math.max(1, Math.abs(shape.width));
    const left = Math.min(shape.x, shape.x + shape.width);
    const alignedX = getAlignedTextX(left, width, shape.textAlign);
    if (paint.fill) ctx.fillText(text, alignedX, shape.y, width);
    if (paint.stroke && paint.strokeWidth > 0) ctx.strokeText(text, alignedX, shape.y, width);
}

/** Builds the compositor pixel cache while keeping the original vector model editable. */
export function rasterizeVectorShapes(width: number, height: number, shapes: readonly VectorShape[]): Uint8Array {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > 64_000_000) {
        throw new Error('La previsualización vectorial supera el límite seguro de 64 millones de píxeles.');
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('No se pudo preparar la previsualización de la capa vectorial.');
    for (const shape of shapes) renderVectorShape(context, shape);
    const image = context.getImageData(0, 0, width, height);
    return new Uint8Array(image.data);
}
