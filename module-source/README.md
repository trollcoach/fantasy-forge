# Fantasy Forge — Foundry VTT v14

Current package target: Foundry VTT 14.371.

## v0.4.1 — client performance, editable preview and UI fixes

- Camera pan and zoom no longer redraw the 100×100 canvas each animation frame. The board raster is generated at base coordinates once; camera movement uses a compositor transform. Partial cell updates are drawn in the same base coordinate system so custom-tool reveal results repaint immediately without zooming or moving the view.
- Cache the GM player-progress schematic by private-map identity and selected material; camera frames no longer rebuild the user-by-cell index.
- Add a manual color brush to the constructor preview. It edits only a draft override map, supports brush sizes 1–15, keeps the normal grid hidden while preview mode is active, and commits the draft only when the GM applies generation. Preview painting, pan and zoom use the same main work surface.
- Add a GM-only visual tool test mode on the private grid. It previews the currently selected unsaved tool mask at a configurable mastery level and tracks the hovered/pinned center without changing any player progress.
- Align preview/image/test overlays with the board origin at every zoom level. Restore the regular canvas/image visibility when leaving preview mode.
- Remove calls to the incompatible native ApplicationV2 nested tab resolver. The workspace's explicit role-aware panel map handles tab clicks directly, eliminating repeated "No matching tab element" errors from the diagnostics.
- Keep player rows at intrinsic height in the scrolling pane, prevent long Russian labels from overflowing buttons, and align theme, open-cell count and diagnostics controls in one responsive header row.
- Open each player's ApplicationV2 profile in a separate window with a cascade position so several players can be inspected side by side.
- Extend diagnostics with full/partial draw counts, slow full-draw count, last/average/max raster time, camera-frame samples and estimated camera FPS during active movement.
- Add regressions for base-coordinate incremental rendering, no-full-redraw camera scheduling, preview override persistence, GM test controls, independent profile windows, responsive card sizing, and explicit workspace tab handling.

Performance note: the new camera FPS field is measured during active pointer movement and is not a continuous background FPS sampler. Run a two-client test in Foundry to compare the player client before/after; this export now contains the relevant render/camera data to make that comparison.

## v0.4.0 — crafting profiles, tools and live preview

- Right-click + drag pans the main grid while either GM brush is active; pointer capture prevents accidental cell edits, and right-click still closes cells when no brush is selected.
- Active brush, full-private-grid and action controls expose pressed state and a strong material-specific accent (iron, steel, silver, mithril).
- Constructor preview is rendered as a camera-aligned overlay on the primary 100×100 grid, not as a separate thumbnail hidden in the scrolling sidebar.
- Added a persistent world-scoped crafting profile store. Each player profile records mastery, assigned tool, total crafts, success/failure counts, per-material/per-item/per-quality/per-tool aggregates, total duration and the latest 30 events.
- Added a separate ApplicationV2 player profile window, launched from the GM Players tab. Only the active GM can change mastery and assigned tools; players can inspect only their own profile.
- Added a persistent custom tool editor with a 9×9 editable footprint matrix. Tool geometry is stored independently from mastery; the public crafting API scales the geometry by mastery without changing the configured base mask.
- Added `window.FantasyForge.crafting.recordEvent(event)` for the future crafting flow and helpers to read profiles and resolve a player's tool footprint. Event IDs are de-duplicated against the retained recent-event window. Player-originated events are sent to the active GM through a sender-authenticated Foundry query.
- Expanded diagnostics to schema v4, up to 4,000 local entries / 1,200 remote entries and 1.5 MB. Export includes current brush/preview modes and profile/tool counts while retaining redaction and offline-client status.

Crafting event contract: `{ materialId, itemType, outcome: "success" | "failure", quality?, toolId?, durationMs?, id? }`. Supply a stable `id` so retries cannot count the same completed craft twice. Call this only once the real crafting action has a final outcome; preview, opening cells, and changing a profile do not count as a craft.

## v0.3.1 — workspace tab navigation hotfix

- Route workspace tab clicks through the documented ApplicationV2 `changeTab(tab, group, {event, navElement})` API.
- Reconcile the active tab state, navigation classes, ARIA state and visible panel after every selection so the sidebar remains usable if delegated native tab discovery misses a nested panel.
- Hide navigation entries that have no rendered panel for the current role or GM private-map state.
- Change the tab bar to a responsive grid so all section names remain visible instead of being clipped by a horizontal scroller.
- Add regression coverage for tab invocation, panel visibility and unavailable role-specific tabs. The existing persistent canvas and engine state are not recreated by tab changes.

## v0.3.0 — layered workspace UI

- Replaced the nested GM-tools page with a task-oriented workspace: persistent grid plus native ApplicationV2 tabs for grid, constructor, players, tools, rules, and player progress.
- The grid canvas is kept mounted outside tab panels. Sidebar navigation never recreates the canvas or resets the camera.
- Camera zoom and pan are client-local, bounded, and persisted per Foundry user. Pan uses stable Pointer Events with pointer capture, touch-action control and animation-frame redraw scheduling.
- Kept the prior data model and GM/player operations: material and item selectors, profile targeting, selected/all GM scope, grid generation, seed controls, palette editing, brush editing, player progress brush, overlay, per-material pattern library, copy/merge learning, and aggregated diagnostics.
- Added four client-local interface themes: Forge, Basalt, Ember and Moonstone.
- Added a layered scene host for future image-reveal rendering: image background, material/grid canvas, effects canvas and overlay plane. All board planes receive the same camera geometry; third-party modules can subscribe to `fantasyForge.sceneLayersReady` and `fantasyForge.sceneCameraUpdated`.
- Added a namespaced `fantasyForge.uiFeedback` hook for future button, forge and interaction sounds. No global click handlers or Foundry style overrides are installed.
- Expanded diagnostics with theme, camera, active workspace tab and mounted scene layers. The private seed and per-user progress arrays remain redacted.
- The storage schema and existing player progress are unchanged; this is a UI architecture release, not a progress reset or map migration.


## Current prototype

- Material-first workflow: iron, steel, silver, mithril.
- Each material has its own shared 100×100 exploration grid.
- The item category is selected in advance; cell results do not change the selected category.
- Opened cells are stored in world settings and synchronized to all connected clients.
- The full hidden map and seed are kept in the active GM client's private settings.
- Players request reveals from the active GM through Foundry's User-query API.
- Revealed state is sanitized before it is sent to another client.

## Stage 3 authority and storage model

The active GM client is the authority for reveal requests. The module is a client-side Foundry package; it does not run custom server code. Full hidden results are therefore stored as client-scoped settings on the active GM, not as world settings that players could inspect. The world-scoped state contains revealed cells only.

The private grid now uses a deterministic seed and sparse manual overrides. Generated cells are calculated on demand, so a normal grid no longer stores 10,000 cell objects per material. Existing v0.2.x full-grid data is migrated to this compact format while retaining manually edited cells and the original seed.

All reveal writes are serialized on the active GM. The sender of a User-query is checked using the authenticated sender information provided by Foundry VTT v14.352+; client-provided requester IDs are not trusted. Socket messages carry only an update notice. Clients then request the sanitized state from the active GM instead of trusting cell data in a broadcast.

### Active GM handover limitation

Because the hidden seed is stored in the active GM's local client settings, another GM client cannot automatically reconstruct it after a handover unless that client already has the same private map locally. If revealed cells exist and the new active GM has no private seed, Fantasy Forge refuses to generate a replacement hidden map. This avoids silently mixing old discoveries with a new hidden grid. Restore the original GM client/private settings before continuing exploration.

## Development validation

The validation workflow checks the manifest, JavaScript syntax, grid-engine unit tests, template/style presence and ZIP packaging. Live two-client testing in Foundry is still required for final runtime verification.


## GM generation studio

The active GM can select four relief profiles (classic camouflage, soft hills, rugged terrain, elongated ridges), adjust patch size, boundary roughness, fine boundary detail, detail scale, stretch and palette color count, and inspect a 100×100 preview before generating. The preview uses the same deterministic color resolver, seed, selected material and settings as the generated hidden grid. Generation is blocked until the visible preview matches the current controls.

Generation settings are stored with the GM-private map alongside the seed and sparse manual overrides. They are never sent to player clients. Existing maps without generation settings migrate to classic defaults, preserving the previous v0.2.7 camouflage appearance.


## Collapsible GM tools and private brush editor (v0.2.10)

The GM tools are collapsed behind a button and expand in normal document flow, never over the forge grid. The GM can generate a random seed, configure generation, change the selected material palette and inspect an exact 100×100 preview before applying the new grid. Patch size is 4–36 cells and color count is a numeric 2–4 input.

Palettes are persisted in the GM-private map. Cells carry stable palette color indices so future gameplay rules can bind an index to an item type or attribute independently of its displayed hex color.

The GM can privately display the complete generated grid and paint it with a square brush from 1 to 15 cells, selecting only existing color indices from the active material palette. Brush strokes are stored as sparse private overrides in a single settings write. Only cells already revealed to players are synchronized publicly; unrevealed edits remain private.


## GM reveal idempotency fix (v0.2.11)

When the active GM has enabled the private full-grid view, ordinary clicks no longer request public reveals. The GM already sees every cell in this mode; the separate brush mode remains the only click action that edits the map. To reveal cells to players, close the private full-grid view and click normally.

The client also skips requests for cells already in the shared public state. The active GM server remains authoritative and serializes reveal requests; repeated or concurrent requests for the same material/cell return the current state without incrementing revision or broadcasting another update. Reveal debug messages now include the coordinates, material, requester and revision as readable text.


## Dynamic palettes and GM pattern library (v0.2.12)

Each material has an independent seed, generation settings, palette and sparse brush overrides. Legacy maps migrate their previous shared seed/settings to each material, retaining current results. The active GM can create named library entries from an accepted material pattern; entries include the material seed, generator settings, all palette colors and GM brush overrides. The library is stored in client-scoped GM settings and is not shared with players or other GM clients.

A selected library entry previews its seed/settings/colors before the GM copies it into the currently selected material grid. Applying an entry changes only that target material's seed, settings, palette and manual overrides; the other material grids remain unchanged. The data format reserves an attributes target type for a future characteristics grid.

The palette editor supports 2–10,000 color indices, matching the 10,000 cells of the 100×100 grid. Only 64 color inputs are mounted at a time; pagination keeps the full palette editable without creating thousands of controls simultaneously. Every index maps to a unique deterministic HEX color until the full grid capacity is reached. Cell colorIndex remains stable and independent of its HEX value across generation, brush editing, private overrides and public revealed cells. The brush chooses a palette index numerically and displays its current color swatch.


## Full grid-capacity color palettes (v0.2.13)

The palette supports 2 to 10,000 color indices: one unique color index for every cell in the 100×100 grid. This is the meaningful upper bound for a 10,000-cell board; larger palettes could never be represented by additional cells. Existing four material colors stay at indices 0–3. Additional colors are generated deterministically and uniquely for the remaining indices.

To keep the Foundry interface responsive with very large palettes, the GM editor mounts 64 color controls per page. Every index remains editable through pagination; all palette values remain in memory and are saved together. The brush chooses a color by numeric palette index and displays its current color swatch, avoiding thousands of dropdown options.


## Per-material reveal reset

The seed-generation and pattern-library reset checkbox is scoped to the currently selected material. Replacing an iron pattern does not clear opened cells in steel, silver or mithril. When checked, only the selected material's public discoveries are reset; when unchecked, the old discovered cells are retained.

## v0.2.14 — brush reset, palette selection and immediate reveal rendering

- Generating a grid with a changed seed, terrain settings or palette clears manual brush overrides for that material. Other materials and their private brush edits remain untouched.
- If public discoveries are kept while the material grid changes, their coordinates remain open but their displayed cell results are recalculated from the new hidden grid. The reset checkbox still closes those discoveries instead.
- Applying a named pattern also refreshes already-open public results against the selected pattern; brush overrides intentionally stored inside that saved pattern are restored as part of the pattern.
- The GM can rename the palette label shown in the editor (for example, replace “Цвет” with “Руда” or another short label). The label is saved per material and included in saved patterns.
- The brush colour control is now a paginated popup containing only palette indices that actually occur in the current 100×100 material grid. It remains lightweight even with large palettes.
- Normal reveal updates repaint only changed cells and their borders. Full canvas rendering remains for panning, zooming, resets and bulk state changes.
- Regression tests cover override clearing, per-material isolation, label persistence, opened-cell refresh and actual palette-colour discovery.

## v0.2.15 — independent player progress and GM progress tools

- Exploration progress is stored privately per Foundry user and material. Players receive only their own opened-cell view; the GM can select any user profile to inspect or edit.
- The previous shared discoveries are migrated once into every existing user profile so the upgrade does not erase the old campaign's revealed cells.
- GM can copy the full progress from one player to another, use a configurable progress brush to open or close multiple cells, and close one cell with the right mouse button.
- Progress updates are processed by the active GM, persisted in the GM-private map, and broadcast as invalidations so each connected player refreshes only their own profile.
- The world setting now contains only a progress revision marker. If a replacement active GM has no local private map while the marker indicates existing progress, the module blocks automatic map regeneration rather than risking data loss.
- Palette colours now have independent names per material and colour index. Names are included in grid cell metadata, canvas hover tooltips, the GM brush colour picker and saved material patterns.
- Cell results are cached by material grid definition and reused across player views, avoiding repeated procedural regeneration as players reveal cells.
- Regression tests cover player isolation, GM open/close operations, progress copying, legacy migration, semantic colour names and private-state sanitization.

## v0.2.16 — progress reset, live refresh and transaction safety

- Fix stale persistence helper references that caused progress copying and checked progress resets during grid generation/pattern application to throw a ReferenceError.
- Generate or apply a material grid and optionally reset that material's progress for every player as one serialized GM operation and one private-map write.
- Serialize colour-name changes with progress and grid operations so a concurrent write cannot overwrite another operation's newer private-map state.
- Preserve socket invalidations that arrive while a player state query is in flight; a follow-up refresh is now guaranteed instead of silently dropping the invalidation.
- Retry player state retrieval while no active GM is connected or after a transient query failure. Resolve the active GM from the direct Foundry getter with a connected-user fallback.
- Include semantic colour-name changes in the shared-state diff and redraw logic.
- Add regression tests for per-player material resets, removed helper references, and immediate incremental/full canvas redraw behaviour.

## v0.2.17 — GM reveal scope, all-player overlay and diagnostics

- The GM's ordinary cell click, right-click close and progress brush share a persisted world setting: apply actions to all GM profiles only, or to every existing GM and player profile.
- The GM canvas can show a schematic, hatched union of all player-discovered cells for the selected material. It reveals only coordinates and the number of players who discovered a cell, never the player's actual cell result or colour. The overlay refreshes even while the GM is viewing a different user's profile.
- Cell click responses now explicitly repaint the affected cell immediately in the originating client instead of relying only on the shared-state diff path.
- Generation no longer requires a stale-preview confirmation click. The Generate button commits the current Seed, material, palette and settings in one action, whether the private GM grid is currently shown or hidden.
- A one-click "Download diagnostics" button is visible to GMs and players. It exports a JSON bundle with the browser console (debug/info/warn/error/log), uncaught window errors, unhandled promise rejections, Foundry/system/world/module metadata, viewport information and Fantasy Forge operation events.
- Diagnostic serialization bounds the buffer and redacts seed values, tokens, passwords, private map data and per-user progress arrays. The export collects this browser client only; server terminal logs and other users' separate browser consoles are not accessible to a page.
- Regression tests cover GM-only versus GM+players writes, mass close, overlay union counts, GM overlay refresh for another player's profile, diagnostic redaction, direct redraw wiring and one-click generation.

## v0.2.18 — non-active GM scope consistency

- GM click payloads now carry the persisted world open-scope setting even when that GM client is not the active request handler.
- The active GM query handler falls back to the world setting when an authenticated GM request omits a scope, so multiple GM clients consistently apply GM-only or GM+players behavior.
- Add an integration regression test for a non-active GM opening a cell while the world scope is set to all profiles.

## v0.2.19 — visible installed version badge

- Show the installed Fantasy Forge version as a badge in the forge window header.
- The badge is populated from Foundry's installed module metadata, which comes from the same version recorded in `module.json`; it is not a hardcoded string.
- Add a regression test that checks the badge binding and manifest version together.

## v0.2.20 — profile-targeted progress, per-material copy and world diagnostics

- GM view selection is now the action target. When "Просматривать сетку от имени" points to a player or another GM, left-click reveal, right-click close and the progress brush all edit only that selected profile.
- The GM action scope is now explicit and defaults to "Только выбранный профиль". "Все профили (GM и игроки)" applies the same cell action or brush stroke to every profile. Changing the scope does not change the selected/viewed profile.
- Progress copy source and target selectors include all GM and player profiles. Copy can target the current material, any other individual material, or all materials. Copying one material preserves every other target material; if the source has no discoveries for that material, only that target grid is cleared.
- The player discovery overlay now stores the exact list of player names per cell. Hovering a marked cell displays the names, while the schematic remains free of player result colours or item results.
- GM diagnostics export now queries every online world client in parallel and combines their bounded client bundles into one `fantasy-forge-world-diagnostics` JSON file. Offline and unavailable clients are listed explicitly. A player export remains local to that player. The export uses Foundry's native `foundry.utils.saveDataToFile` helper where available and a Blob fallback otherwise.
- Diagnostic entries are bounded both by count and total serialized size; oversized console payloads are compacted before inclusion. Export is protected against concurrent clicks and restricted remote collection queries to GM requesters.
- Regression tests cover selected-profile clicks, mass scope, per-material copy, target-empty material clearing, exact hover names, client query authorization, one-click collection of online clients, offline status and the native download helper.

