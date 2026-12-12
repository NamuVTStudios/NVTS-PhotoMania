import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ecosystemRoot = path.dirname(repositoryRoot);
const manifestPath = path.join(ecosystemRoot, "NVTS-Shared-Core", "libraries", "registry", "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

test("PhotoMania is assigned only the shared image I/O and color-management runtimes", () => {
    const assigned = manifest.libraries
        .filter((library) => library.consumers.includes("NVTS-PhotoMania"))
        .map((library) => library.id)
        .sort();
    assert.deepEqual(assigned, ["opencolorio", "openimageio"]);
});

test("PhotoMania loads both imaging runtimes through public Shared Core exports", () => {
    const imageIOPath = path.join(repositoryRoot, "packages/image-processing/src/shared-core/SharedCoreImageIO.ts");
    const colorPath = path.join(repositoryRoot, "packages/image-processing/src/shared-core/SharedCoreColorManagement.ts");
    assert.match(fs.readFileSync(imageIOPath, "utf8"), /@nvts\/shared-core\/libraries\/openimageio/);
    assert.match(fs.readFileSync(colorPath, "utf8"), /@nvts\/shared-core\/libraries\/opencolorio/);
});


test("PhotoMania exposes the shared float-RGBA image pipeline through its public image-processing package", () => {
    const pipelinePath = path.join(repositoryRoot, "packages/image-processing/src/shared-core/SharedCoreImagePipeline.ts");
    const packageEntryPath = path.join(repositoryRoot, "packages/image-processing/src/index.ts");
    assert.match(fs.readFileSync(pipelinePath, "utf8"), /@nvts\/shared-core\/libraries\/image-pipeline/);
    assert.match(fs.readFileSync(packageEntryPath, "utf8"), /SharedCoreImagePipeline/);
});
