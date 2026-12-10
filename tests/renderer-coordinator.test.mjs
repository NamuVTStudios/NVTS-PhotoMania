import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createViteTestServer } from './helpers/vite-test-server.mjs';

let vite;
let RendererCoordinator;

before(async () => {
    vite = await createViteTestServer();
    ({ RendererCoordinator } = await vite.ssrLoadModule('/packages/renderer/RendererCoordinator.ts'));
});

after(async () => {
    await vite?.close();
});

class FakeCanvas {
    constructor(ownerDocument) {
        this.ownerDocument = ownerDocument;
        this.width = 300;
        this.height = 150;
        this.clientWidth = 200;
        this.clientHeight = 100;
        this.offsetWidth = 200;
        this.offsetHeight = 100;
        this.style = {};
        this.dataset = {};
        this.attributes = new Map();
        this.parentElement = null;
        this.isConnected = true;
    }

    setAttribute(name, value) {
        this.attributes.set(name, value);
    }

    remove() {
        this.parentElement?.removeChild(this);
        this.isConnected = false;
    }
}

class FakeHost {
    constructor() {
        this.children = [];
        this.isConnected = true;
    }

    append(canvas) {
        canvas.parentElement = this;
        canvas.isConnected = true;
        this.children.push(canvas);
    }

    removeChild(canvas) {
        this.children = this.children.filter((item) => item !== canvas);
        canvas.parentElement = null;
    }
}

function createHarness() {
    const ownerDocument = {
        createElement: () => new FakeCanvas(ownerDocument),
        getElementById: () => null,
        documentElement: {},
    };
    const inputCanvas = new FakeCanvas(ownerDocument);
    inputCanvas.style.width = '200px';
    inputCanvas.style.height = '100px';
    inputCanvas.style.transform = 'translate(8px, 4px) scale(1.5)';
    inputCanvas.style.transformOrigin = 'center center';
    inputCanvas.dataset.renderScale = '1.5';
    const surfaceHost = new FakeHost();
    return { inputCanvas, surfaceHost };
}

function createBackend(canvas, kind, options = {}) {
    const backend = {
        kind,
        ensureCalls: [],
        writes: 0,
        renders: 0,
        destroyed: false,
        failureHandler: null,
        setFailureHandler(handler) {
            this.failureHandler = handler;
        },
        ensureSize(width, height) {
            this.ensureCalls.push([width, height]);
            if (options.failEnsureSize) throw new Error('ensureSize failed');
        },
        writeRegion() {
            this.writes += 1;
            if (options.failWrite) throw new Error('writeRegion failed');
        },
        setOpacity(value) {
            this.opacity = value;
        },
        async capturePixels() {
            if (options.failCapture) throw new Error('capturePixels failed');
            return { width: 2, height: 1, pixels: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) };
        },
        render() {
            this.renders += 1;
            if (options.failRender) throw new Error('render failed');
            canvas.width = 640;
            canvas.height = 320;
        },
        destroy() {
            this.destroyed = true;
        },
    };
    return backend;
}

function provider(id, create) {
    return { id, isSupported: () => true, create };
}

test('initial provider failure uses a fresh canvas for the next backend', async () => {
    const { inputCanvas, surfaceHost } = createHarness();
    let failedSurface;
    let activeSurface;
    const backend = createBackend(null, 'canvaskit');
    const providers = [
        provider('webgpu', async (canvas) => {
            failedSurface = canvas;
            canvas.claimedContext = 'webgpu';
            throw new Error('pipeline initialization failed after context claim');
        }),
        provider('canvaskit', async (canvas) => {
            activeSurface = canvas;
            assert.notEqual(canvas, failedSurface);
            assert.equal(canvas.claimedContext, undefined);
            return backend;
        }),
    ];

    const renderer = await RendererCoordinator.create(inputCanvas, surfaceHost, providers);
    assert.equal(renderer.kind, 'canvaskit');
    assert.equal(surfaceHost.children.length, 1);
    assert.equal(surfaceHost.children[0], activeSurface);
    assert.equal(failedSurface.parentElement, null);
    renderer.destroy();
});

test('runtime write failure switches backend and repaints the document before capture', async () => {
    const { inputCanvas, surfaceHost } = createHarness();
    let firstBackend;
    let secondBackend;
    let firstSurface;
    let secondSurface;
    let recoveryCalls = 0;
    const providers = [
        provider('webgpu', async (canvas) => {
            firstSurface = canvas;
            firstBackend = createBackend(canvas, 'webgpu', { failWrite: true });
            return firstBackend;
        }),
        provider('canvaskit', async (canvas) => {
            secondSurface = canvas;
            secondBackend = createBackend(canvas, 'canvaskit');
            return secondBackend;
        }),
    ];

    const renderer = await RendererCoordinator.create(inputCanvas, surfaceHost, providers);
    renderer.setRecoveryHandler(async () => {
        recoveryCalls += 1;
        renderer.writeRegion(0, 0, 1, 1, new Uint8Array(4), 4);
        renderer.render();
    });

    renderer.ensureSize(20, 10);
    renderer.writeRegion(0, 0, 1, 1, new Uint8Array(4), 4);
    const snapshot = await renderer.capturePixels();

    assert.equal(snapshot.width, 2);
    assert.equal(recoveryCalls, 1);
    assert.equal(firstBackend.destroyed, true);
    assert.equal(secondBackend.writes, 1);
    assert.equal(secondBackend.renders, 1);
    assert.equal(secondBackend.ensureCalls[0][0], 20);
    assert.equal(secondBackend.ensureCalls[0][1], 10);
    assert.notEqual(firstSurface, secondSurface);
    assert.equal(firstSurface.parentElement, null);
    assert.equal(surfaceHost.children.length, 1);
    assert.equal(surfaceHost.children[0], secondSurface);
    assert.equal(inputCanvas.width, 640);
    assert.equal(inputCanvas.height, 320);
    assert.equal(secondSurface.style.transform, inputCanvas.style.transform);
    assert.equal(secondSurface.dataset.renderScale, '1.5');

    renderer.destroy();
});

test('runtime ensureSize and render failures recover while preserving size and opacity', async () => {
    const firstHarness = createHarness();
    let firstBackend;
    let secondBackend;
    const ensureProviders = [
        provider('webgpu', async (canvas) => {
            firstBackend = createBackend(canvas, 'webgpu', { failEnsureSize: true });
            return firstBackend;
        }),
        provider('canvaskit', async (canvas) => {
            secondBackend = createBackend(canvas, 'canvaskit');
            return secondBackend;
        }),
    ];
    const ensureRenderer = await RendererCoordinator.create(firstHarness.inputCanvas, firstHarness.surfaceHost, ensureProviders);
    ensureRenderer.setOpacity(0.35);
    ensureRenderer.setRecoveryHandler(() => ensureRenderer.render());
    ensureRenderer.ensureSize(32, 16);
    await ensureRenderer.capturePixels();
    assert.equal(firstBackend.destroyed, true);
    assert.equal(secondBackend.ensureCalls[0][0], 32);
    assert.equal(secondBackend.ensureCalls[0][1], 16);
    assert.equal(secondBackend.opacity, 0.35);
    ensureRenderer.destroy();

    const renderHarness = createHarness();
    let failedRenderBackend;
    let recoveredRenderBackend;
    const renderProviders = [
        provider('webgpu', async (canvas) => {
            failedRenderBackend = createBackend(canvas, 'webgpu', { failRender: true });
            return failedRenderBackend;
        }),
        provider('canvaskit', async (canvas) => {
            recoveredRenderBackend = createBackend(canvas, 'canvaskit');
            return recoveredRenderBackend;
        }),
    ];
    const renderRenderer = await RendererCoordinator.create(renderHarness.inputCanvas, renderHarness.surfaceHost, renderProviders);
    renderRenderer.setRecoveryHandler(() => renderRenderer.render());
    renderRenderer.ensureSize(24, 12);
    renderRenderer.render();
    await renderRenderer.capturePixels();
    assert.equal(failedRenderBackend.destroyed, true);
    assert.equal(recoveredRenderBackend.renders, 1);
    renderRenderer.destroy();
});

test('capture failure waits for document reconstruction and captures from the fallback backend', async () => {
    const { inputCanvas, surfaceHost } = createHarness();
    let firstBackend;
    let secondBackend;
    const providers = [
        provider('webgpu', async (canvas) => {
            firstBackend = createBackend(canvas, 'webgpu', { failCapture: true });
            return firstBackend;
        }),
        provider('canvaskit', async (canvas) => {
            secondBackend = createBackend(canvas, 'canvaskit');
            return secondBackend;
        }),
    ];

    const renderer = await RendererCoordinator.create(inputCanvas, surfaceHost, providers);
    renderer.setRecoveryHandler(() => renderer.render());
    const snapshot = await renderer.capturePixels();

    assert.equal(snapshot.width, 2);
    assert.equal(firstBackend.destroyed, true);
    assert.ok(secondBackend);
    assert.equal(secondBackend.renders, 1);
    renderer.destroy();
});

test('backend device-loss notification uses the next provider and destroy is idempotent', async () => {
    const { inputCanvas, surfaceHost } = createHarness();
    let firstBackend;
    let secondBackend;
    const providers = [
        provider('webgpu', async (canvas) => {
            firstBackend = createBackend(canvas, 'webgpu');
            return firstBackend;
        }),
        provider('canvaskit', async (canvas) => {
            secondBackend = createBackend(canvas, 'canvaskit');
            return secondBackend;
        }),
    ];

    const renderer = await RendererCoordinator.create(inputCanvas, surfaceHost, providers);
    renderer.setRecoveryHandler(() => undefined);
    firstBackend.failureHandler(new Error('simulated device loss'));
    await renderer.capturePixels();

    assert.equal(firstBackend.destroyed, true);
    assert.equal(secondBackend.kind, 'canvaskit');
    renderer.destroy();
    renderer.destroy();
    assert.equal(secondBackend.destroyed, true);
});