# NVTS-PhotoMania — Technical Design Document (TDD)

## Status and scope

This document describes the current repository implementation. It is not a promise that every planned feature is already implemented. The code is a browser-first prototype with a TypeScript application/document model, a C++ engine compiled to WebAssembly, a WebGPU renderer with WebGL2 fallback, and browser-backed file/storage APIs.

## Technical principles

- **TypeScript owns document structure and metadata.** The `DocumentController` manages `LayerNode` instances, grouping, layer properties, structure snapshots, and document-level orchestration.
- **C++/WebAssembly owns sparse pixel tile surfaces and the main raster compositor.** The UI writes edits through bindings instead of treating JSON as pixel storage.
- **The engine is tile-oriented.** Tiles are 256×256 pixels in RGBA8 format. Mutations mark tiles dirty; the compositor recomposes changed tiles and the renderer uploads affected regions.
- **Rendering is backend-agnostic at the UI boundary.** `RendererBackend` is implemented by WebGPU and WebGL2 renderers. WebGPU is attempted first; WebGL2 is used as a fallback where setup allows.
- **Some features have UI-level rendering paths.** When a document contains filter layers, supported masks, or enabled layer styles, `AppDocumentFeatures.ts` composes those effects by tile using Canvas 2D. Local brush edits invalidate only affected tiles plus effect padding; layer/property changes trigger a full invalidation. The presence of non-destructive effects and filter padding are cached until a general invalidation, avoiding a full layer-tree scan for every brush dab. Layer style bounds are included in tile padding so outer effects have room to render beyond the alpha bounds. Filter tiles are processed across animation frames (up to eight tiles or roughly 6 ms per frame); a single expensive tile can exceed that budget, but a full-canvas invalidation no longer loops through every tile in one frame. While drawing through an enabled transform/colorization mask dependency, full filtered recomposition is deferred until the stroke ends so every dab does not restart the full-document tile queue. Otherwise it uses the Wasm compositor refresh path.
- **Panel modules do not own independent engines.** Each panel module defines/renderers its UI and forwards document mutations through callbacks to the `App` coordinator.
- **Preferences and plugin management are dock-style panels.** They are mounted in the application root and shown/hidden without a modal backdrop. Preferences sections are switched within the panel; settings continue to use the existing versioned local-storage key and save callback. The Edit menu binds directly to the existing history and layer operations rather than duplicating document logic.
- **Layer Styles remain non-destructive document metadata.** The shared `LayerStyles` model stores the standard effect families plus repeatable ordered arrays for additional instances. `normalizeLayerStyles` clamps/validates persisted inputs; `LayerStyleRenderer` composes visual results on temporary Canvas 2D surfaces and leaves the source layer buffer untouched. The Effects panel owns the editable draft; style masks are the canonical per-layer source when present.

## Monorepo packages

| Package | Responsibility | Principal code |
|---|---|---|
| `packages/engine` | C++ tile store, layer tree/compositor, blend modes, pixel history | `tiled_layer.{h,cpp}`, `compositor.{h,cpp}`, `history.{h,cpp}`, `blend.h`, `engine.cpp` |
| `packages/wasm-bindings` | Emscripten/Embind exports, typed API wrappers, engine memory and dirty-tile helpers | `index.ts`, `ts-wrapper/EngineSession.ts`, `DirtyTiles.ts`, `SafeMemory.ts`, `BlendMode.ts` |
| `packages/renderer` | Rendering contract and WebGPU/WebGL2 implementations | `RendererBackend.ts`, `createRenderer.ts`, `webgpu/`, `webgl2/` |
| `packages/shared` | Shared document-format constants and types | `nvtsphoto.ts` |
| `packages/document-model` | Layer/document tree, pixel bridge, structural actions, integrated undo/redo | `DocumentController.ts`, `EditSession.ts`, `types.ts` |
| `packages/storage` | `.nvtsphoto` serialization, file open/save, recent projects, linked-image handles | `NvtsPhotoIO.ts`, `RecentProjects.ts` |
| `packages/templates` | Per-program catalogue that composes common immutable presets from Shared Core with PhotoMania-specific comic, animation, and texture definitions | `src/index.ts`, specialist preset modules |
| `packages/ui` | Application entry point, startup orchestration, feature modules, toolbar, panels, workspaces, preferences and plugins; consumes the template registry and Shared UI gallery | `App.ts`, `app/*.ts`, `managers/*.ts`, `panels/*.ts`, `workspaces/*.ts` |
| `apps/web` | Vite entry point, index HTML, global styles, public assets/Wasm runtime | `src/main.ts`, `src/styles.css`, `vite.config.ts` |

## NVTS Shared Core integration (target architecture)

`NVTS-Shared-Core` will be an independent repository alongside `NVTS-PhotoMania`, `NVTS-Launcher`, and the other NVTS applications. It must not be nested inside PhotoMania or the NamuVT Studios website. Its Rust crates will expose narrowly scoped, versioned modules (for example: shared types, native document-format primitives, compression, geometry, and task/runtime utilities). Each application will depend only on the modules it uses.

For browser applications, Rust modules intended for the browser will be compiled to WebAssembly and exposed through a small TypeScript adapter. Native desktop components such as NVTS-Launcher can consume native Rust libraries. The web UI remains TypeScript; the shared core does not own application panels or DOM behavior.

**Current PhotoMania status:** this repository still builds its tile store, compositor, and pixel history from C++ through Emscripten/Embind. `packages/shared` is currently a PhotoMania workspace package for document and layer types; it is not yet the ecosystem-wide Rust core. No C++ engine files or generated Emscripten artifacts may be removed until a Rust implementation has passed behavioral parity tests for tile writes, composition, dirty-tile reporting, memory handling, and undo/redo. The Rust migration is therefore incremental and has not been activated in this repository yet.

The first safe integration stage is to stabilize the shared contracts and native-format compatibility policy. Publish/version the independent core only after its public API and tests are stable; do not add a dangling Git/path dependency to PhotoMania before that repository exists and contains a tagged release.

## Shared template package

`@nvts/templates` remains a workspace package separate from `@nvts/ui`, but its runtime model is now owned by `NVTS-Shared-Core`. `TemplateDef` aliases the shared `TemplateDefinition` contract. Shared Core provides the immutable `Template` value object, validation, inheritance resolution, `TemplateRegistry`, generic standard-format catalogs, and explicit per-product template assignments. `Template` implements the stable `id`, `name`, and `kind` metadata contract from `AppObject`, but it does not extend `AppObject` because preset definitions do not require a live-object initialization/disposal lifecycle.

PhotoMania composes all 19 reusable Shared Core presets (social media, screen/video, A4, animation, storyboard, and UV/2D texture) with 17 local comic, manga, and manhwa presets. Generic definitions must be authored once in Shared Core and assigned to products by documented domain need; programs without a matching reusable preset keep their own domain-specific template model. The local `@nvts/templates` package is only an aggregation layer and exposes the composed read-only `TEMPLATES` catalogue. `printProfile.ts` continues to convert millimetres to pixels and calculate canvas, trim, and safe-area rectangles.

The home-screen selector is rendered by `createTemplateGallery` from `NVTS-Shared-UI`. The gallery owns only reusable selection UI; PhotoMania's `HomeScreenController` remains responsible for applying the selected template's dimensions and metadata when creating a document. Do not duplicate generic template definitions in PhotoMania or Shared UI; keep only product-specific definitions in the local aggregation package.

## Runtime data model

### Document

`DocumentState` stores `id`, `name`, `width`, `height`, and an ordered root `layers` array. `LayerNode` adds a runtime engine ID, tree children, and metadata specific to the layer type. Child arrays are ordered from bottom to top; the Layers panel visually reverses the sequence so the topmost layer is displayed first.

### Layer types

`packages/shared/src/nvtsphoto.ts` declares the following layer types:

- `paint` (and legacy `raster` on load): editable pixel layer.
- `fill`: solid-color pixel surface plus `fillColor` metadata.
- `file`: image layer whose pixel data is embedded in the native project, with optional file-link metadata (`sourceLinkId`, source name, last-modified timestamp, and file size).
- `filter`: non-destructive effect node with `filterKind` and `filterStrength`.
- `vector`: editable `vectorShapes` metadata and a rasterized preview for the current compositor.
- `text`: editable text/font/position/style metadata and a rasterized preview.
- `group`: child layer nodes with group opacity/blend settings.

Supported layer blend-mode identifiers are `normal`, `multiply`, `screen`, and `overlay`. Filter kinds currently defined by the app are grayscale, invert, sepia, blur, brightness, and contrast.

### Text and vector representation

Vector objects use a typed shape model (`VectorShape`) with coordinates and geometry attributes; Bézier points may contain incoming/outgoing control coordinates. The UI can select, move, resize and edit object fields and export a vector layer as SVG. The compositor currently consumes the vector layer's rasterized preview, not a fully vector-native scene. Selection bounds are derived from each shape's effective rendered geometry; Bézier bounds evaluate curve extrema using their control handles rather than treating the control polygon as visible path. The canvas overlay, hit-testing, resize transform and SVG rotation pivot share that calculated center. Geometry edits remap anchors and control handles together so the selection frame does not drift away from its vector path. Simple vector-drawing tools currently include rectangle, rounded rectangle, ellipse, line, pen/Bézier, polygon, star, freehand, polyline and spiral; all are registered in the shared tool catalog with dedicated UI entries and SVG assets.

Text metadata includes content, origin, font family, size, color, style, alignment, line height, letter spacing, stroke, and background settings. A rasterized RGBA preview is stored in the layer's pixel data for display/composition. Text remains editable at the model level, but exact visual appearance still depends on font availability/rendering in the browser.

## Rendering and pixel pipeline

### Tile storage

`TiledLayer` stores sparse 256×256 RGBA8 tiles. An absent tile represents transparency; a tile allocated for a layer contains a fixed-size pixel buffer. Writes mark tiles dirty. Pixel writes can notify the history manager before mutation, allowing snapshots of the pre-edit tile state. JS-to-C++ and C++-to-JS rectangle operations reuse a bounded scratch buffer (up to two 256×256 RGBA tiles, 512 KiB) for ordinary painting regions, while large one-off transfers use temporary memory so each layer does not retain a document-sized buffer.

### Compositor

The Wasm `Compositor` owns the runtime layer tree and output surface. It supports groups, visibility, opacity, movement/reparenting, and four blend modes. Composition proceeds bottom-to-top and tracks dirty regions. The principal blend implementation accumulates premultiplied floating-point color during composition and emits RGBA8 output.

Filter layers are represented as metadata nodes and use the `App` tile compositor path when any filter layer is present. That path applies Canvas 2D filter operations to the existing composition below each filter layer and then blends the result according to layer opacity. This is non-destructive in terms of source pixel data, but it is currently a UI-side composition path rather than a C++/GPU filter graph.

### Renderer

The app targets one canvas using the common `RendererBackend` interface:

- `WebGPURenderer`: primary backend when the browser and adapter support it.
- `WebGL2Renderer`: fallback backend.

The app uploads dirty image regions to the renderer. `WebGPURenderer` passes views backed by a regular `ArrayBuffer` directly to `writeTexture`; it copies only when a view is backed by shared memory that is not directly accepted by that API. Resizing/recreating a renderer texture may require reuploading image content.

### Tool class hierarchy

`packages/ui/src/tools/ToolsBase.ts` is the common abstract parent for concrete editor tools and declares each tool's target (`any`, `raster`, or `vector`) plus `canUseLayer()`. `ToolsRaster` and `ToolsVectors` specialize the target compatibility contract. The catalog currently registers paint tools (brush, eraser, line, rectangle, ellipse, fill, clone stamp), vector tools (vector selection and comic frame/panel), and layer-independent tools (hand, eyedropper, text). `ToolManager` owns the catalog, active tool ID, and compatibility lookup; the app still owns pointer gestures and document commits.

`AppEventFeatures.ensureToolTargetLayer()` resolves target compatibility before activating a raster or vector drawing tool. It keeps a compatible visible/unlocked active layer; otherwise it inserts a new compatible layer above the current visible/unlocked selection, or at the document root when the selection is hidden/locked. It intentionally does not reuse an older compatible raster layer below the active foreground layer, which would make new strokes appear to do nothing. Vector selection is different: it activates an existing editable vector layer and does not create an empty one. `AppLayerStateFeatures.syncToolAvailability()` keeps raster/vector drawing tools available because target-layer resolution is automatic; vector selection remains unavailable until an editable vector layer exists. New text layers also fall back to the document root when the selected layer is hidden or locked, preventing them from inheriting an unusable group context.

The clone stamp captures a source point using `Alt + click`. Each dab reads only its mapped source patch. When source and destination are the same layer, original tile snapshots are retained for the 256×256 destination tiles touched by the stroke; source patches overlay those original tile pixels so the clone does not progressively sample its own output. This avoids allocating a full-document source buffer for every clone stroke. The self-clone tile cache is limited to 64 MiB per stroke; if a stroke exceeds that limit, it is canceled before the next write and its state is cleared. The tool samples the chosen source layer rather than the merged visible composite.

The comic frame/panel tool is vector-targeted. In **Outer frame** mode, one click creates an outline rectangle matching the full document dimensions. In **Panel** mode, a drag creates an outline rectangle. A single call to `replaceVectorContent` persists each new shape and its rasterized preview as one history operation. The tool currently creates rectangular panels; slanted, rounded, gutter-aware, and automatic panel layouts remain future extensions.

### Multiparadigm design: object-oriented and functional programming

NVTS-PhotoMania uses object-oriented programming (OOP) for stateful domain components and functional programming for calculations and transformations that can remain independent of mutable application state. Choose the paradigm that best fits the responsibility; do not introduce classes or inheritance solely to satisfy a pattern.

- **Abstraction:** expose domain operations through focused contracts, such as the abstract tool base and manager APIs, while keeping DOM, rendering, and engine details behind their boundaries.
- **Encapsulation:** components such as `ToolManager` and `SymmetryManager` own their mutable state and expose explicit operations or snapshots rather than allowing unrelated modules to mutate internal fields directly.
- **Inheritance:** use `ToolsBase` and its specializations when concrete tools share a real compatibility contract and behavior. Do not build artificial inheritance trees for plain data definitions or standalone algorithms.
- **Polymorphism:** use shared tool and strategy contracts to select interchangeable behavior, including the strategies registered through `EditorStrategies.ts`, rather than expanding a single conditional path for every tool.
- **Functional programming:** prefer pure functions for geometry, validation, normalization, and data transformations. Inputs should be explicit; outputs should be new values; avoid mutating shared state inside calculations. Use declarative operations such as `map`, `filter`, and `reduce` when they improve readability.
- **Side-effect boundaries:** keep DOM events, canvas drawing, persistence, network calls, and engine mutations at explicit application/UI boundaries. Coordinate these effects through focused controllers or callbacks.

For example, `SymmetryManager` encapsulates whether symmetry is enabled, which axes are active, and the configured center. `createSymmetryPoints` calculates original and reflected document coordinates as a pure function; the drawing pipeline applies those points to the editing engine. The geometry helper therefore does not need to know about DOM events or pixel storage.

For future changes to tools, layers, masks, templates, and other domain components, apply abstraction, encapsulation, inheritance, and polymorphism where each improves cohesion, substitution, or extensibility. Pair stateful OOP components with pure functions for calculations. Keep work incremental, favor methods with one primary responsibility (usually no more than three related tasks), avoid nested control-flow structures where practical, and verify each change with unit tests plus integration checks at UI/document/rendering boundaries.

### Strategy pattern

Tool-specific algorithms are selected through strategy contracts instead of being embedded in a single conditional path. `EditorStrategies.ts` provides `BrushStrategy` implementations for painting and erasing, `CloneStampStrategy` for source-pixel copying, `FillStrategy` implementations for contiguous and global fills, and `ImmediateToolStrategy` implementations for eyedropper, text creation, and vector selection. `AppDrawingFeatures` selects the appropriate implementation from the active tool and fill configuration.

Filter composition follows the same approach: `FilterProcessor.ts` keeps registries of interchangeable CSS and pixel-processing functions. The registries are shared by destructive filters, non-destructive filter layers, and image sampling, preventing those paths from implementing different versions of the same effect. Raster selection is not currently a standalone tool; the selection strategy currently covers vector selection.

## Tool editing

The UI handles pointer gestures, zoom/pan coordinate conversion, tool configuration, geometric brush stamps, fill selection, eyedropper sampling, and text/vector editing interactions. Pixel changes are written to engine-backed layer surfaces through `EditSession`/document controller methods. Brush/eraser dabs are queued and processed by animation-frame batches, up to 64 dabs or approximately 4 ms per frame, then yield to the browser. A single large dab can still exceed that budget. Expensive rasterization, merged color sampling, some filter operations, and full-document serialization can still use Canvas APIs or synchronous JavaScript loops; the engine has not yet been moved to a Worker.

## Undo/redo design

The Wasm `HistoryManager` observes pixel writes and captures the old contents of touched tiles once per action. Undo/redo swaps tile buffers rather than copying entire layers. The configured history budget (512 MiB by default) is shared by pixel snapshots and TypeScript structural snapshots. The native history manager includes snapshots for the active pixel action when trimming committed entries, rather than waiting until mouse release. The memory indicator includes pixel snapshots in undo/redo and snapshots held by an active action; structural metadata is estimated using UTF-8 JSON size. Oldest available actions are discarded when the combined budget is exceeded. This is a practical history bound, not a total process-memory guarantee: it excludes browser/GPU textures, working canvases, and JS/C++ allocator overhead.

The TypeScript `DocumentController` maintains structure/property actions (create, duplicate, delete/restore, reparent/reorder, rename, layer properties, and supported text/vector content updates) alongside pixel-history actions. The controller coordinates the undo and redo stacks so the user navigates document mutations in sequence. A newly recorded action invalidates the redo branch in both layers of history. Opening another document initializes a fresh history. UI history entries are synchronized to the Wasm engine's retained undo/redo counts, so discarded pixel actions are not presented as available.

History is not persisted inside `.nvtsphoto`; it represents the current editing session.

## Native file format: `.nvtsphoto` 0.1.0

The file is a ZIP created with `fflate` and includes:

```text
project.nvtsphoto
├─ manifest.json
└─ layers/
   └─ <layer-id>/
      └─ pixels.rgba
```

`manifest.json` includes:

- `format: "nvtsphoto"`, format `version`, and generator metadata.
- Document ID/name/dimensions and declared color space (`sRGB`) / bit depth (`8`).
- The layer hierarchy and each layer's visibility, lock state, opacity, blend mode, and type-specific metadata.
- Pixel paths for pixel-backed layers; empty pixel layers can omit pixel blobs.
- An `extensions` record reserved for future format additions.

The current serializer stores each pixel-backed layer as a full uncompressed RGBA byte array inside a deflated ZIP entry (`layers/<id>/pixels.rgba`). Despite the sparse tile representation in memory, this is not a sparse/per-tile on-disk format. A loader validates format identity, major version, dimensions, required manifest/pixel entries, and expected RGBA byte length. Older `raster` layer names are normalized to `paint` on load.

External source-file handles cannot be embedded as live operating-system handles in the project file. The manifest stores source metadata/link ID; the corresponding browser `FileSystemFileHandle` is held separately in IndexedDB, subject to browser permissions.

### Compatibility policy (proposed; current format unchanged)

The current loader accepts the `nvtsphoto` format identifier, validates the major version, rejects invalid dimensions or missing/incorrect pixel payloads, and normalizes the legacy `raster` layer type to `paint`. It does not currently implement a general migration chain. Preserve this behavior while the format remains at `0.1.0`; add compatibility only with fixtures for each documented legacy case. Before a future format-version change, record the schema delta, identify whether conversion is lossless, add a version-specific migration function and fixtures, and retain the original file unless conversion succeeds. Unknown major versions should continue to fail clearly; additive fields can remain forward-compatible only when their owning reader safely ignores them. This policy documents future compatibility expectations and does not add migration code or change serialized data today.

## Persistence and browser APIs

### Open and save

`packages/storage/src/NvtsPhotoIO.ts` packages/unpackages `.nvtsphoto` files. In supporting browsers, File System Access API file pickers are used for open/save/save-as and a `FileSystemFileHandle` can be retained for subsequent Save. Other browsers use a classic file input and a download for the native document; the classic fallback does not provide persistent direct-write handles.

Serialization and decompression are synchronous today. A 1 GiB per-entry ceiling is used as a basic protection against oversized ZIP entries; this is not a full archive-security sandbox.

### Recent projects

`packages/storage/src/RecentProjects.ts` stores project snapshots and metadata in IndexedDB. The Preferences option is opt-in; disabling it clears the recent-project store. Removing one recent entry removes the browser-held snapshot/metadata, not the original file on disk. Recent-project snapshots are browser-local and should not be treated as a substitute for saving a native file.

### Linked image layers

The source image's pixels are embedded in the document so the layer remains usable even when the original file is unavailable. When File System Access API supports it, the app stores file handles under IndexedDB, keyed by a link ID, and records source metadata so it can offer a manual refresh/relink interaction. File handles may require permission renewal and are not portable across browsers/devices. No continuous file watcher is implemented.

### Comic Manager

Comic configuration uses `format: "nvts-comic-config"`, `version: 1`, and the fixed filename `comicConfig.json`. Its persisted properties include project/folder names, title/author, reading direction, page dimensions, DPI, bleed, safe margin, gutter, facing-page setting and the ordered page list.

When folder access is supported, a chosen base directory contains a project folder with `comicConfig.json`, `páginas/`, and `exportación/`. Each comic page is a separate `.nvtsphoto` document in the pages directory. Exporting a project copy copies the JSON config and already-saved page documents into `exportación/` and `exportación/páginas/`; this workflow does not produce final PDF/CBZ/rendered output.

Without directory access, the configuration can still be stored in browser local storage and imported/exported as JSON, but the manager cannot create real directories or default file destinations.

### Preferences and workspace state

Theme, recent-project opt-in, workspace selection, plugin source code, comic config fallback, and file handles are stored in browser storage (local storage and/or IndexedDB, depending on the data). These settings are local to a browser profile unless the user exports a config file or native project.

## Panel and plugin architecture

Each substantial panel has its own TypeScript file in `packages/ui/src/panels/`:

- `LayersPanel.ts`
- `HistoryPanel.ts`
- `AdvancedToolOptionsPanel.ts`
- `ComicManagerPanel.ts`
- `FilterPanel.ts`
- `LayerEffectsPanel.ts`
- `VectorEditorPanel.ts`
- `PluginsPanel.ts`
- `PreferencesPanel.ts`
- `StoryboardPanel.ts` — shot list and JSON export
- `AnimationTimelinePanel.ts` — tracks and keyframe cells
- `Panel.ts` — shared base class for panel controllers

Shared UI managers live in `packages/ui/src/managers/`, including `AppManager.ts`, `AppStartupManager.ts`, `UIManager.ts`, and `DockLayoutManager.ts`. Each workspace configuration lives in `packages/ui/src/workspaces/` and is collected by its `index.ts`.

`packages/ui/src/App.ts` is the application entry point. `AppManager` coordinates the home-screen transition, while `AppStartupManager` mounts the editor shell, initializes the renderer and Wasm engine, and handles startup errors. The editor implementation is divided into feature modules under `packages/ui/src/app/`: shared state and internal contracts (`AppBase.ts`), document/rendering (`AppDocumentFeatures.ts`), workspaces (`AppWorkspaceFeatures.ts`), comic-project workflows (`AppComicFeatures.ts`), layer-state synchronization (`AppLayerStateFeatures.ts`), layer operations (`AppLayerPanelFeatures.ts`), vector editing (`AppVectorFeatures.ts`), event wiring (`AppEventFeatures.ts`), drawing and filling (`AppDrawingFeatures.ts`), sampling (`AppSamplingFeatures.ts`), and file/history workflows (`AppFileFeatures.ts`). Pure helpers and comic file-system utilities live in `AppUtilities.ts`; the editor shell markup lives in `components/EditorTemplate.ts`. The feature classes share one editor instance through an internal inheritance chain to preserve existing state and event behavior during this incremental extraction. Global styling and theme tokens remain in `apps/web/src/styles.css`.

`DockLayoutManager.ts` turns all six right-dock panels—including Storyboard and Animation Timeline—into docking slots. Workspace-specific layout overrides are stored separately; the **Restore workspace defaults** command clears all saved overrides so the active workspace reapplies its code-defined preset and other workspaces use their presets on next switch. It supports header-drag reordering, floating windows with move/resize controls, resizing between docked panels, and a draggable splitter for the overall side-dock width. It stores per-workspace layout state in local storage, including panel visibility, order, floating position/size, docked heights, dock width, and global panel visibility. Panel DOM nodes are moved rather than recreated so their tool and document event handlers remain attached. Each workspace's default visibility and order is defined in its own file under `packages/ui/src/workspaces/`; Storyboarding and Animation keep the animation timeline at the bottom, and Storyboarding also displays the storyboard panel.

### Plugin loading

Plugins are JavaScript ES modules selected by the user as `.js`/`.mjs` files. Their source is persisted in local storage and re-imported on startup through a blob URL. The first loader does not support relative imports and exposes the preliminary `PluginApi` defined in `PluginsPanel.ts`.

Available API operations: identity (`appName`, `version`), `registerMenuAction`, `notify`, `getDocumentInfo`, `getLayers`, `createLayer`, `renameLayer`, and `setLayerProperties`. A plugin can mutate the current document indirectly through these operations; support for history is determined by the underlying app operation. There is no sandbox or permission/capability isolation, so installed plugins execute with the page's available JavaScript privileges. The API is not guaranteed stable across versions.

## Build and development

```bash
pnpm install
pnpm dev
pnpm typecheck
pnpm test
pnpm build
```

The root scripts activate the Emscripten toolchain automatically and rebuild the C++/Wasm engine before development, production builds, and tests. Run the standalone command only when you intentionally need to rebuild the engine:

```bash
pnpm build:wasm
```

`pnpm test` runs the focused regression suite sequentially to prevent concurrent Vite/WebSocket test servers from competing for resources. The suite requires the generated `packages/wasm-bindings/build/engine.js` and `.wasm` artifacts. The deployment workflow runs this suite after type checking and before the production build.

The web app uses Vite, monorepo aliases and COOP/COEP dev-server headers. The browser must load the appropriate generated Wasm JavaScript/binary assets for the engine to initialize.

On Windows, a broken Corepack/NVM executable or PATH ordering can make the `pnpm` command fail even when the pnpm package itself is installed. Diagnose executable resolution (`Get-Command pnpm -All` in PowerShell) before changing project dependencies. Do not hardcode per-user absolute paths or add machine-specific PowerShell workarounds to repository files. Keep `pnpm-lock.yaml` and the repository package-manager configuration intact when the failure is external to the project.


## Version 1.0 implementation constraints

This section records implementation architecture and engineering constraints, not individual Jira issues. Jira is the source of truth for the Version 1.0 task breakdown, subtasks, priorities, owners, statuses, and verification evidence. Keep implementation ticket lists out of this document; update the TDD when an architecture decision, interface, or technical constraint changes.

### Layer-mask editing and canvas preview

`packages/ui/src/panels/LayerMaskEditor.ts` renders every mask attached to the active layer in the single right-side `Layer Masks` panel. The typed renderer registry keeps transform, colorization, filter-stack, and style controls local to each expandable mask entry; do not create separate side panels for individual mask types. `AppLayerPanelFeatures.ts` keeps edits in a draft session. Apply calls `DocumentController.replaceLayerMasks` once so the full edit becomes one undoable mutation; Cancel restores the original mask snapshot and discards the draft. The canvas preview is managed by `LayerMaskPreviewController.ts`, which captures the before image and supports before-only, 50/50 split, and after-only modes. Preserve source pixels and history until Apply is chosen, and keep saving, opening, undo/redo and navigation blocked while a dirty draft is pending.

### Layer command routing

Layer-menu dispatch is isolated in `packages/ui/src/app/LayerMenuCommandRouter.ts`. The router allows paint-layer creation without a current selection, reports missing selection before layer-dependent commands, and ignores unknown commands. The application supplies the action callbacks, so the router does not depend on the DOM or document controller. `tests/layer-core-operations.test.mjs` covers route guards and controller-level layer create, duplicate, rename, delete, stale-ID rejection, and undo/redo behavior.

Keep menu markup in `packages/ui/src/components/ShellTemplates.ts` and route actions through the relevant application feature/event modules. Menu callbacks should not duplicate document mutation logic. Layer creation, duplication, rename, delete, reorder, visibility, locking, opacity, blending, and style edits should go through the established document/application APIs. Invalid or stale layer selections must fail safely, UI state should remain synchronized with document state, and supported structural changes should use the existing history mechanism.

### Layer-style data and rendering

The shared style model is defined in `packages/shared/src/nvtsphoto.ts`, keeping style types independent of DOM and panel classes. It represents Stroke, Drop Shadow, Inner Shadow, Outer Glow, Inner Glow, Bevel/Emboss, Satin, Color Overlay, Gradient Overlay, and Pattern Overlay, plus ordered arrays for additional instances of every family. Style edits are stored in a `styles` mask (`Style Mask`) and rendered through the tiled composition path. The legacy `layerStyles` layer property remains a read-compatible fallback for older documents; applying styles migrates that data into the mask and clears the legacy field.

`packages/image-processing/src/effects/LayerStyleRenderer.ts` owns alpha-mask generation and effect drawing. The tiled Canvas 2D composition path in `AppDocumentFeatures.ts` draws enabled effects to temporary surfaces rather than writing to source pixel buffers. Tile padding accounts for enabled effects to reduce clipping and seams. Effect-property changes must invalidate the rendered composite, disabling effects must restore the base appearance, and unsupported layer kinds must have explicit behavior. Bevel/Emboss uses an alpha-gradient approximation and should not be described as a physically accurate or feature-identical implementation.

Parameter defaults and normalization must be deterministic; numeric values and colors must be bounded; invalid optional values should fall back safely; and clone/snapshot paths must not share mutable nested style objects.

### Native format version policy

The current writer emits `.nvtsphoto` manifest version `0.1.0`. The reader accepts the compatible `0.1.x` patch line, normalizes legacy optional metadata (`generator` and `extensions`), and converts legacy `raster` layer identifiers to the current `paint` runtime type. A change to the minor or major schema line is rejected until an explicit migration path and regression fixtures are added. Patch releases must not introduce incompatible manifest changes. Preserve unknown manifest properties when normalizing so optional extension data is not discarded.

### Native persistence and document history

`packages/storage/src/NvtsPhotoIO.ts` serializes style-mask data through the layer's `masks` metadata and normalizes legacy `layerStyles` when loading older files. `DocumentController.adopt()` must clone style metadata when rebuilding runtime layer nodes from an unpacked document; otherwise the manifest can contain effects that disappear when the controller is constructed. The `.nvtsphoto` format identifier and major version remain unchanged because this field is optional and additive. Existing documents without this field must remain readable.

Style changes use `DocumentController.setLayerAppearance` and the existing property-history path; do not add a parallel history stack for effects. Applying opacity, blend mode, and style-mask settings is recorded as one coherent document mutation, undo/redo restore the previous/current values, canceling the panel causes no document mutation, and the affected composite refreshes after a change. The `styles` mask is serialized through the same `masks` field as other masks and is normalized on load. These behaviors require runtime regression evidence before release sign-off.

### Design pattern integration boundaries

- **Command:** `packages/document-model/src/commands/DocumentCommand.ts` defines reversible operations and `CallbackDocumentCommand` adapts existing callbacks. Pixel history remains in the Wasm `HistoryManager`; structural/property history is coordinated by `DocumentController`. Not every mutation has yet been migrated to a dedicated domain command class.
- **Observer:** `packages/document-model/src/DocumentEvents.ts` provides UI-independent, revisioned document notifications. `DocumentController.subscribe()` returns an unsubscribe function. The application subscribes when a document is installed and disposes that subscription before replacing it; the document model must not import UI panels.
- **Adapter:** `packages/storage/src/adapters/DocumentFormatAdapter.ts`, `NvtsPhotoFormatAdapter`, and `DocumentFormatRegistry` provide a format-independent interface, currently with `.nvtsphoto` registered. The open/save helpers accept encoder/decoder callbacks, and UI open/save/recent-project flows resolve through the registry. `RendererProvider` and `RendererProviders.ts` provide common backend selection for WebGPU and WebGL2.

These are initial integrations rather than a claim that all operations and formats are fully migrated. Command history ordering, observer disposal/error isolation, format-registry coverage, and renderer fallback behavior must be supported by integration test evidence before being considered release-certified.

### Release verification requirements

Version 1.0 validation covers clean dependency installation, TypeScript checks, WebAssembly and production builds, automated regression tests, and a browser smoke test of the deployment. Automated tests must clean up Vite/WebSocket servers on success and failure. The production browser check includes Wasm initialization, home-screen entry points, create/open/save/save-as, layer editing, undo/redo, and reopening a saved `.nvtsphoto` document. Test or build steps must not be silently removed to work around a failing check.

## Technical constraints and next steps

### Current constraints

- The app/engine are not moved to a Worker; pointer work, filter paths and native ZIP processing can block the main thread.
- Pixel format is sRGB RGBA8 only; no ICC-managed or 16/32-bit color pipeline is present.
- The on-disk layer format is full-layer RGBA per entry; per-tile persistence is not implemented.
- The compositor and filters are not a full GPU render graph. Filter layers use Canvas 2D composition when present.
- Text and vector compositor images are raster previews, even though their metadata is editable. The vector editor lacks several features of a dedicated vector illustration app.
- Comic Manager organizes individual native page files but does not support a native multipage canvas or PDF/CBZ output.
- Plugins are not sandboxed and API versioning/permissions are not yet formalized.
- Recent projects, plugin records, comic fallback configuration, and file handles are local to a browser profile.

### Suggested technical roadmap

1. Add automated unit/integration tests for document round-trips, layer operations, pixel/structural history ordering, tool interactions, Comic Manager persistence, and plugin lifecycle.
2. Move expensive serialization/compositing/filter jobs to Workers where platform APIs allow it; evaluate `OffscreenCanvas` support.
3. Add migration tests and formally version manifest schemas, layer type metadata, and plugin API.
4. Introduce sparse/per-tile disk storage to avoid full-document full-layer serialization costs.
5. Improve vector source/render separation and direct Bézier node/handle editing.
6. Build reliable comic output pipelines (PDF/CBZ and image sequences) separately from the native per-page document format.
7. Profile the renderer, texture memory, and history retention on large documents before adopting advanced atlases or compute-shader paths.


## Storyboarding and animation panels

`packages/ui/src/panels/StoryboardPanel.ts` implements an editable shot list, persists its data in `localStorage`, and exports it as `storyboard.json`. `packages/ui/src/panels/AnimationTimelinePanel.ts` implements tracks and keyframe cells with local persistence. Cells can be selected with a click, and keyframes can be toggled with a double-click. Reusable animation and storyboard presets are catalogued in Shared Core; `packages/templates/src/` contains only PhotoMania-specific comic, manga, and manhwa definitions. Playback is currently a UI preview, not an animation renderer.

## Incremental refactoring conventions

- **Aim for no more than three tasks or responsibilities per function or method whenever practical.** If a method validates data, builds objects, mutates state, wires events, and updates the UI, move those responsibilities into clearly named helpers. An orchestration method should primarily coordinate the steps.
- **Do not nest control-flow structures.** Prefer guard clauses and early returns. When a loop needs conditional or additional iteration logic, delegate the body to a helper instead of placing another `if`, loop, or `switch` inside it. Keep each helper focused and avoid changing behavior just to satisfy a stylistic rule.
- Work in bounded subtasks: identify a method, extract one responsibility, run TypeScript checks and available tests, review the diff, then continue.
- Do not split code mechanically by line count. Prioritize cohesive responsibilities, clear names, real reuse, and preservation of observable behavior.
- Do not claim the refactor is complete while large methods remain unreviewed or checks are pending. Record remaining candidates and verification limits.

### Responsibility-refactoring status

The incremental decomposition has extracted responsibilities into the following modules while retaining public APIs where applicable:

- `packages/ui/src/App.ts`: small application entry point and startup-facing adapter; `AppStartupManager.ts` coordinates editor initialization, while feature logic resides in `packages/ui/src/app/`.
- `packages/ui/src/components/Toolbar.ts` and `packages/ui/src/panels/`: toolbar creation; rendering and events for Layers, Preferences, Comic Manager, Storyboard, Animation Timeline, and Vector Editor; advanced controls split by tool type.
- `packages/ui/src/screens/HomeScreenController.ts` and `packages/ui/src/components/ShellTemplates.ts`: home screen and shell templates separated from the main application coordinator.
- `packages/document-model/src/DocumentController.ts`: layer duplication, linked-layer replacement, and deletion validation.
- `packages/document-model/src/LayerTreeQueries.ts`: tree and mask queries; these no longer live in the UI package.
- `packages/image-processing/src/`: brush stamps, colorization, tiled filter layout, and pixel filters, isolated from panel rendering.
- `packages/vector/src/`: canvas vector-shape rendering and SVG serialization, independent of editor controls.
- `packages/ui/src/managers/DockLayoutManager.ts`, `packages/ui/src/persistence/`, `packages/ui/src/components/`, and `packages/ui/src/screens/`: docking coordination, UI state persistence, reusable shell components, and full-screen controllers are separated by responsibility.
- `packages/storage/src/NvtsPhotoIO.ts` and `RecentProjects.ts`: manifest creation/restoration, file reads/writes, and recent-project tracking.
- `packages/ui/src/panels/PluginsPanel.ts`: plugin lifecycle, loading, and UI rendering split into controller methods.
- `packages/ui/src/managers/DockLayoutManager.ts`: the `createDockLayoutManager` factory creates a controller; panel slots, drag events, floating/docking, resizing, layout serialization, and restoration are distributed among focused methods.
- `packages/renderer/webgpu/WebGPURenderer.ts` and `packages/renderer/webgl2/WebGL2Renderer.ts`: resource creation, canvas sizing, `contain`-scale calculation, and render command submission are separated into methods.
- `packages/ui/src/app/AppSamplingFeatures.ts`: full-document and single-pixel sampling share helpers for raster layers, groups, and filters. `AppLayerPanelFeatures.ts` owns layer thumbnails and linked-file refresh.

The latest static control-flow audit scanned 153 project TypeScript/JavaScript files, including tests, and detected zero nested control-flow structures in the audited authored source. The audit intentionally excludes generated outputs (`packages/shared/src/index.js`, `packages/shared/src/nvtsphoto.js`, and `packages/wasm-bindings/build/engine.js`), installed dependencies, `build/`, `dist/`, and repository metadata. Responsibility extraction spans the document model, image processing, UI, storage, vector rendering, docking, and tests while preserving public APIs where practical. Pixel-filter, colorization, tile-layout, comic-divider, and clone-stamp behavior has been compared in isolated checks. Layer-style model and renderer helpers have isolated checks for defaults, enablement, normalization, clone isolation, and tile padding. The current code changes add regression coverage for controller-level style restoration and format-adapter selection; these Vite-based tests still need to pass in an environment with project dependencies installed. Do not treat a static audit or syntax check as a substitute for typechecking, the full suite, production build, or browser verification.


## Comic panel layers and clipping

- The comic tool supports an outer page frame, rectangular panels, and a split/cut mode that creates either one full-page horizontal or vertical divider or two parallel dividers with configurable spacing. The live preview reflects the selected line count and spacing.
- Creating a rectangular panel also creates a dedicated paint layer whose `comicClipBounds` metadata limits brush, eraser, clone-stamp, shape, and fill writes to the panel rectangle. The bounds are serialized in `.nvtsphoto` files.
- The panel border remains editable vector content on the selected vector layer; the dedicated paint layer is selected after creation.
- Current limitation: panel clipping is rectangular; polygonal and slanted panel boundaries are not yet supported.


Comic frame splitting creates straight dividers from the gesture start/end points, supports one or two parallel lines with adjustable spacing, and opens the full-page outer frame border where the dividers meet it when a matching frame rectangle exists.

### WebAssembly heap export compatibility

The engine build explicitly exports `HEAPU8` with `-s EXPORTED_RUNTIME_METHODS=HEAPU8`. Newer Emscripten releases no longer expose standard heap views on the returned module by default, while the TypeScript memory wrappers need `module.HEAPU8`. `EngineClient.create` validates this contract and reports an actionable initialization error if the export is missing.

## Design pattern implementation — Version 1.0

### Command pattern

- `packages/document-model/src/commands/DocumentCommand.ts` defines the reversible `DocumentCommand` contract and `CallbackDocumentCommand` adapter for existing mutation callbacks.
- `DocumentController` records structural history entries as commands with a label, undo/redo operations, and memory accounting. Existing pixel history remains delegated to the Wasm `HistoryManager`; both kinds are coordinated by the controller's history stack.
- Validation boundary: execute/undo/redo ordering, redo-stack invalidation, memory trimming, and exception safety are not yet fully certified by integration tests. Existing mutation sites are wrapped in commands incrementally; they have not all been rewritten as dedicated domain command classes.

### Observer pattern

- `packages/document-model/src/DocumentEvents.ts` defines UI-independent document change events and listener contracts.
- `DocumentController.subscribe()` exposes an unsubscribe function and publishes revisioned notifications for recorded structural changes, pixel edits, undo, and redo.
- `AppDocumentFeatures` subscribes when a document is installed and unsubscribes before replacement. The UI coordinator refreshes panels, history, and rendering in response; the document model does not import or call UI code.
- Validation boundary: listener failure isolation, subscription disposal during document replacement, and duplicate refresh behavior still require integration-test evidence.

### Adapter pattern

- `packages/storage/src/adapters/DocumentFormatAdapter.ts` defines a format-independent encode/decode contract. `NvtsPhotoFormatAdapter` adapts the current `.nvtsphoto` serializer and `DocumentFormatRegistry` selects readers/writers. The initial registry contains `.nvtsphoto`; other formats can be added without changing callers.
- `packages/renderer/RendererProvider.ts` defines a provider contract and `RendererProviders.ts` adapts WebGPU and WebGL2 creation to the common `RendererBackend` interface. Provider fallback is sequential because canvas contexts cannot safely be initialized concurrently on the same canvas.
- The document-open/save helpers accept injected decoder/encoder callbacks, and UI flows for opening, saving, recent-project snapshots, and comic-page loading resolve through `DocumentFormatRegistry`. The registry currently contains only `.nvtsphoto`, but the call sites now share one selection boundary for future formats.

### Design-pattern verification status

The latest recorded control-flow audit detected zero nested control-flow structures across 153 audited authored source files; this is a static audit only. A full TypeScript typecheck, Vite-based test suite, production build, and browser smoke test must still be executed and recorded for the current commit. Treat these patterns as initial integrations, not release-certified implementations, until integration tests and production verification provide evidence.

## Development tracking

Jira owns actionable implementation work, subtasks, priorities, owners, statuses, and completion evidence. This TDD owns architecture, technical contracts, implementation constraints, and verification strategy. Do not duplicate Jira tickets or their status fields here. Update this document when the architecture or a technical decision changes; update Jira when work is planned, assigned, completed, or verified.


## Comic guides and repeatable layer strokes

`packages/ui/src/features/comics/ComicGuideOverlay.ts` draws non-destructive bleed, trim, safe-area, grid and symmetry-axis overlays on a separate canvas. The vertical and horizontal symmetry controls operate independently and share `SymmetryManager` with raster drawing: brush, eraser, smudge and liquify strokes are mirrored only across the selected axes. The point-reflection algorithm lives in the pure `createSymmetryPoints` function, while the manager encapsulates enabled axes and center settings.

The advanced tool options follow single-responsibility separation: `AdvancedToolOptionsPanel.ts` contains only the panel-shell template; `AdvancedToolOptionsController.ts` coordinates the active tool; `ToolOptionsRegistry.ts` maps each tool identifier to its definition; and each of the 15 tools owns its UI and event bindings in a separate module under `packages/ui/src/panels/advanced-tool-options/tools/`. Shared pure helpers live in `shared.ts`, so common sliders and control binding are reused without putting every tool's behavior into one panel file. This is a local application of SOLID's Single Responsibility Principle alongside object-oriented settings/context types and functional rendering/geometry helpers.

`LayerStyles` retains a legacy singular property for each style family and optional ordered arrays for additional instances. The renderer processes enabled instances in order and calculates effect padding where an effect expands beyond source alpha. The Layer Effects panel can add, configure, and remove instances for all ten style families; `.nvtsphoto` normalization preserves backward compatibility for older singular-only documents.


### Cross-platform WebAssembly build

The root scripts automatically build and copy the WebAssembly engine before `pnpm dev`, `pnpm build`, and `pnpm test`. Use `pnpm build:wasm` only when you want to rebuild the engine by itself. `tools/build-wasm.mjs` activates an emsdk installation under the user home directory on Windows, or uses the active `EMSDK` environment on POSIX systems.


## Editor startup ordering

`App.initializeEditor()` must create and install the initial `DocumentController` before calling `bind()`. Initial tool-panel synchronization reads `ctl.doc.layers` to determine layer and tool availability, so binding controls while `ctl` is still uninitialized causes startup to fail with `Cannot read properties of undefined (reading 'doc')`. The startup-order regression test in `tests/editor-feature-wiring.test.mjs` asserts that document creation remains before editor binding.


## Layer movement and canvas comparison regressions

- Move gestures store the starting pointer and target layer ID, then commit a direct content translation through pixel history, text metadata, or vector-shape history. The move path does not call `beginLayerTransformSession` and does not mutate the layer mask collection.
- Mask comparison toolbar visibility is controlled by Layer Masks panel visibility; captured snapshots remain internal while the panel is closed. Before renders the full snapshot, split clips the full snapshot to the before half above the current canvas, and after renders the current canvas only.
- WebGPU and WebGL2 clear with zero alpha; the canvas stage remains transparent so the existing workspace background shows through the contain-fit margins.
- Regression coverage includes vector Bézier-handle translation, panel-gated comparison visibility, and transparent letterbox clear values.

### Selection mask and tool routing

Selection geometry and magic-wand flood fill are isolated in `packages/ui/src/tools/RasterSelection.ts`. The editor owns the transient selection mask and preview; raster write paths restore destination pixels outside the selection before committing. Selection state is not embedded into layer masks or persisted as a destructive layer change. Normal Move modifies the selected layer content directly and must not create or modify transform masks; non-destructive transforms remain an explicit layer command.


## Illustration tool and layer interaction details

- Preferences persist separate `layerDeleteBehavior` and `maskDeleteBehavior` values (`remove` or `clear`). `AppEventFeatures.deleteSelectedElementFromShortcut` checks active text entry, reads the relevant preference, and routes to the document controller's remove/clear operation.
- The layer tree uses native drag-and-drop payloads with a discriminated `kind: 'layer' | 'mask'` shape. The panel delegates all mutations through `moveLayerRelative` and `moveMaskRelative`; rendering remains separate from state mutation.
- `AppDrawingFeatures.beginElementMove` creates a content-only pointer gesture. Commit dispatches by layer type: vector geometry translation, text-coordinate/raster-preview update, or pixel-surface movement. `beginLayerTransformSession` is reserved for the explicit non-destructive transform action and rejects invocation while the Move tool is active.
- Brush presets are immutable catalog data grouped by `BrushCategory`; tool settings are applied through the existing brush option binding rather than branching the renderer per preset.
- Polygon selection and selection-brush operations update the raster selection mask; erasure subtracts from that mask. Vector line correction uses a Douglas–Peucker pass and declines Bézier paths with explicit control handles instead of silently discarding those handles.
- Fill gap closure builds a binary color-match mask, closes small boundary gaps using morphology, and passes the mask into the existing flood-fill matching path. Radius is limited to the UI-supported values.
- Smudge modes share one stroke pipeline with mode-specific strengths and blend weighting. Contour gradient uses its own normalized distance calculation.
- The keyboard shortcut map is checked against the complete `ToolId` union by regression tests so additions cannot silently ship without a shortcut.


### Vector stroke erasing and ruler geometry

`packages/ui/src/app/VectorStrokeEraser.ts` is a pure geometry helper. It projects the pointer onto supported line/polyline/freehand paths, finds the closest hit, calculates intersections with other supported paths, and returns replacement polyline segments outside the erased interval. `AppDrawingFeatures` commits the returned shape list through the existing vector history path. Closed/filled figures and Bézier curves use the existing whole-object fallback; intersection splitting is not claimed for those shapes.

`packages/ui/src/features/comics/RulerGeometry.ts` builds line, curve, perspective, fisheye, parallel, radial, and concentric guide paths from document bounds. `ComicGuideOverlay.ts` renders these paths on the dedicated non-exported overlay canvas. The guides do not yet create editable ruler objects or constrain stroke input.

## Canvas stage and overlay layout

The document canvas is the only non-overlay flex item inside `.canvas-stage`. Tool previews, selection previews, mask comparisons, and guides are positioned as absolute overlays with their own stacking order. In particular, `#selection-preview` must remain absolutely positioned and must never participate in the stage's flex layout: it covers the stage for selection feedback, but it is not part of the document page. Keeping it out of flex sizing prevents the selection overlay dimensions from shifting the centered document canvas. Pointer-to-document conversion continues to use the document canvas `getBoundingClientRect()` so zoom, pan, and aspect-ratio fitting share one coordinate source.

## AppObject Architecture

- Keep `AppObject` free of DOM, renderer, persistence, and framework dependencies.
- Use optional capability interfaces (`Updatable`, `Renderable`, `Serializable`, and `Selectable`) instead of adding unrelated methods to the base class.
- Prefer composition and narrow interfaces over deep inheritance.
- Consumer repositories must depend on the versioned `@nvts/app-object` package from NVTS-Shared-Core; do not copy its source into application repositories.
- PhotoMania uses `ApplicationObject` for the editor application, `ToolObject` for every registered editor tool, `PanelObject` for DOM-backed panels, `DocumentObject` for the runtime document controller, and `CommandObject` for reversible structural document commands. The application and document are initialized through the shared lifecycle; the tool manager initializes tools and maintains their active state. Managers, controllers that only coordinate services, DTOs, renderer backends, adapters, and pure processing functions remain independent unless they represent a genuine application object.
- In the combined ecosystem archive, PhotoMania resolves the package through a sibling `link:` dependency. For standalone repository releases, publish the package and replace the local link with its published semver version.


## Shared Core runtime integration

- Depend on `@nvts/shared-core` through its public package exports; do not import vendor bundle paths directly.
- The renderer coordinator tries WebGPU first and WebGL2 second. Each provider receives a fresh output canvas; the stable input canvas remains responsible for pointer input and geometry.
- OpenImageIO decoding is lazy and restricted to the declared supported extension set (`jpg`, `jpeg`, `tif`, `tiff`, `bmp`, `tga`, `ppm`). Unsupported formats continue through the native browser decoder path and are not routed to OpenImageIO.
- OpenColorIO transforms require explicit input/output color-space names and RGBA dimensions; they are not applied implicitly.


## Tool SVG registry and toolbar mapping

- Store dedicated tool artwork in `apps/web/src/icons/tools/<tool-id>.svg`.
- Map every `ToolId` declared by `packages/ui/src/tools/ToolCatalog.ts` to `.tool-icon--<tool-id>` in `apps/web/src/styles.css`.
- Each tool button in `packages/ui/src/components/EditorTemplate.ts` must use the matching tool ID class; do not borrow another tool's icon class.
- Keep selection tools distinct and validate SVG XML, asset existence, CSS mask mapping, and toolbar references whenever the catalog changes.
- UI action icons that are not editor tools may continue using their own separately named assets.

### Shared Core module resolution

OpenImageIO and OpenColorIO are exposed through explicit package export maps in `NVTS-Shared-Core/package.json`. Vite aliases map canonical public specifiers and physical-layout compatibility specifiers to executable `index.mjs` entrypoints. TypeScript paths map the same specifiers to their corresponding `index.d.ts` declarations. This keeps runtime resolution and static typing aligned and avoids relying on declaration files as runtime modules. PixiJS is intentionally not a PhotoMania dependency because the native document renderer and vector rasterizer already cover the application's current rendering responsibilities.

### Shared template model

The `Template` value object, validation, inheritance resolver, and `TemplateRegistry` are provided by `NVTS-Shared-Core`. `Template` is intentionally not an `AppObject` subclass because a template is immutable preset data rather than a live object with an initialize/dispose lifecycle. PhotoMania receives all 19 generic presets assigned by Shared Core and composes them with its 17 local comic, manga, and manhwa presets. The new-project selector uses `createTemplateGallery` from `NVTS-Shared-UI`; the UI component renders and selects a preset while PhotoMania's document controller remains responsible for applying its dimensions and metadata.

## Shared Core library assignments

The following runtime assignments are provisioned through public `@nvts/shared-core` exports. Each runtime is loaded lazily at the feature boundary; vendor bundles and WASM initialization remain owned by Shared Core.

| Runtime | Version | Consumer service | Intended responsibility |
|---|---:|---|---|
| `opencolorio` | 2.6.0 | `imagePipeline` | explicit RGBA color-space transformations |
| `openimageio` | 3.2.2.0 | `imagePipeline` | experimental image decoding/encoding through verified formats only |

PhotoMania is the only assigned imaging consumer that keeps dedicated application wrappers rather than the generic integration package. Its existing `SharedCoreImageIO` and `SharedCoreColorManagement` modules call the public OpenImageIO and OpenColorIO exports respectively. PixiJS is intentionally not assigned because the native WebGPU/WebGL2 document renderer owns the primary canvas pipeline. A new `SharedCoreImagePipeline` wrapper exposes the combined float-RGBA image I/O/color service for workflows that need that contract; the established RGBA8 import and color-transform adapters remain available for existing editor paths.

OpenImageIO remains experimental. The application must query/use the verified capability list, preserve browser-native fallback for unsupported formats, and must not assume PNG or RAW support from this runtime.

OpenImageIO is experimental and supports only the verified formats exposed by its runtime capability object. Unsupported formats must continue through the application’s native or alternate decoder path.
