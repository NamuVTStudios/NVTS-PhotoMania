import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { test } from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('root TypeScript project includes web/shared sources and excludes native targets', async () => {
    const config = JSON.parse(await readFile(path.join(repoRoot, 'tsconfig.json'), 'utf8'));
    assert.deepEqual(config.include, ['packages/**/*.ts', 'apps/web/**/*.ts']);
    assert.ok(config.exclude.includes('apps/android/**'));
    assert.ok(config.exclude.includes('apps/linux/**'));
    assert.ok(config.exclude.includes('apps/windows/**'));
});

test('Capacitor config does not require the CLI package to typecheck the web workspace', async () => {
    const source = await readFile(path.join(repoRoot, 'apps/android/capacitor.config.ts'), 'utf8');
    assert.doesNotMatch(source, /from\s+['"]@capacitor\/cli['"]/);
    assert.match(source, /satisfies CapacitorProjectConfig/);
});
