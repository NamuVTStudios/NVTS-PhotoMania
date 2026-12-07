import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const homeController = readFileSync(new URL('../packages/ui/src/screens/HomeScreenController.ts', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');

test('PhotoMania template gallery uses a bounded, independently scrollable grid', () => {
    assert.match(homeController, /className:\s*'photomania-home-template-gallery'/);
    assert.match(styles, /#home-template-gallery\s+\.nvts-template-gallery__grid\s*\{[^}]*max-height:\s*clamp\(220px,\s*38vh,\s*360px\)/s);
    assert.match(styles, /#home-template-gallery\s+\.nvts-template-gallery__grid\s*\{[^}]*overflow-y:\s*auto/s);
    assert.match(styles, /overscroll-behavior-y:\s*contain/);
});
