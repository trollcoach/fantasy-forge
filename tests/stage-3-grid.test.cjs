const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(
  path.join(__dirname, "../module-source/scripts/main.js"),
  "utf8"
);
const template = fs.readFileSync(
  path.join(__dirname, "../module-source/templates/grid.hbs"),
  "utf8"
);
const profileTemplate = fs.readFileSync(
  path.join(__dirname, "../module-source/templates/profile.hbs"),
  "utf8"
);
const css = fs.readFileSync(
  path.join(__dirname, "../module-source/styles/forge.css"),
  "utf8"
);
const manifest = JSON.parse(fs.readFileSync(
  path.join(__dirname, "../module-source/module.json"),
  "utf8"
));
const sandbox = {
  Hooks: { once() {}, on() {} },
  CONFIG: { queries: {} },
  foundry: {
    applications: {
      api: {
        ApplicationV2: class ApplicationV2 {},
        HandlebarsApplicationMixin: Base => Base
      }
    }
  },
  game: {},
  window: {},
  console
};
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: "main.js" });
const grid = sandbox.window.FantasyForge.grid;
const diagnostics = sandbox.window.FantasyForge.diagnostics;
const plain = value => JSON.parse(JSON.stringify(value));

test("same seed and coordinate always produce the same result", () => {
  const a = plain(grid.generateCell("stage3-test-seed", "iron", 17, 42));
  const b = plain(grid.generateCell("stage3-test-seed", "iron", 17, 42));
  assert.deepEqual(a, b);
});

test("camouflage cell color is deterministic and item type remains seed-stable", () => {
  const seed = "legacy-seed";
  const x = 21, y = 63;
  const cell = plain(grid.generateCell(seed, "iron", x, y));
  const expectedColor = ["#7f858c", "#a7b0b8", "#5f6670", "#c1c6cb"][
    grid.getPatchColorIndex(seed, "iron", x, y)
  ];
  assert.equal(cell.color, expectedColor);
  assert.equal(cell.itemType, "helmet");
  assert.equal(cell.result, "Железо: Шлем");
});

test("invalid material and out-of-range coordinates are rejected", () => {
  assert.equal(grid.generateCell("seed", "unknown", 1, 1), null);
  assert.equal(grid.generateCell("seed", "iron", -1, 1), null);
  assert.equal(grid.generateCell("seed", "iron", 100, 1), null);
  assert.equal(grid.generateCell("seed", "iron", 1.5, 1), null);
});

test("legacy full grid migrates to sparse manual overrides", () => {
  const legacy = {
    seed: "legacy-seed",
    cellsByMaterial: {
      iron: {
        "3,4": { x: 3, y: 4, color: "#ff0000", result: "Custom", itemType: "axe", manual: true },
        "5,6": { x: 5, y: 6, color: "#a7b0b8", result: "Железо: Меч", itemType: "sword", colorIndex: 1 }
      }
    }
  };
  const migrated = plain(grid.normalizePrivateMap(legacy, "legacy-seed"));
  assert.deepEqual(Object.keys(migrated.overridesByMaterial.iron), ["3,4"]);
  assert.equal(migrated.schemaVersion, 5);
  assert.equal(migrated.seed, "legacy-seed");
  assert.equal(grid.getCellFromPrivateMap(migrated, "iron", 3, 4).result, "Custom");
  assert.deepEqual(
    plain(grid.getCellFromPrivateMap(migrated, "iron", 5, 6)),
    plain(grid.generateCell("legacy-seed", "iron", 5, 6))
  );
});

test("compact override map is normalized and malformed cells are dropped", () => {
  const map = grid.normalizePrivateMap({
    schemaVersion: 2,
    overridesByMaterial: {
      iron: {
        "0,0": { x: 0, y: 0, color: "javascript:alert(1)", result: "A".repeat(200), itemType: "invalid" },
        "100,1": { x: 100, y: 1, color: "#ffffff", result: "bad", itemType: "sword" },
        "1,2": null
      }
    }
  }, "seed");
  const cell = plain(grid.getCellFromPrivateMap(map, "iron", 0, 0));
  assert.equal(cell.color, "#7f858c");
  assert.equal(cell.result.length, 160);
  assert.equal(cell.itemType, "sword");
  assert.equal(grid.getCellFromPrivateMap(map, "iron", 100, 1), null);
});

test("public state rejects invalid cells and only keeps known materials", () => {
  const state = grid.sanitizePublicState({
    revision: 9,
    openedByMaterial: {
      iron: {
        "1,2": { x: 1, y: 2, color: "#00ff00", result: "Found", itemType: "sword" },
        "100,1": { x: 100, y: 1, color: "#ffffff", result: "Out", itemType: "sword" },
        "bad": { x: 2, y: 3, color: "#ffffff", result: "Bad key", itemType: "sword" }
      },
      unknown: { "1,1": { x: 1, y: 1, color: "#ffffff", result: "Fake", itemType: "sword" } }
    }
  });
  assert.equal(Object.keys(state.openedByMaterial.iron).length, 1);
  assert.equal(state.openedByMaterial.iron["1,2"].result, "Found");
  assert.equal(state.openedByMaterial.iron["100,1"], undefined);
  assert.equal(state.openedByMaterial.unknown, undefined);
  assert.equal(state.revision, 9);
  assert.equal(grid.countOpenedCells(state), 1);
});

test("public sanitizer supports the earliest single-grid state", () => {
  const state = grid.sanitizePublicState({
    opened: { "7,8": { x: 7, y: 8, color: "#ffffff", result: "Legacy", itemType: "sword" } }
  });
  assert.equal(state.openedByMaterial.iron["7,8"].result, "Legacy");
});


function createRuntimeHarness() {
  const onceHandlers = new Map();
  const users = new Map();
  const settings = new Map();
  const socketEvents = [];
  const socketListeners = new Map();
  const savedFiles = [];
  const gm = { id: "gm-1", active: true, isGM: true, isBanned: false };
  const player = { id: "player-1", active: true, isGM: false, isBanned: false };
  users.set(gm.id, gm);
  users.set(player.id, player);
  let activeGMId = gm.id;

  const game = {
    user: gm,
    users: {
      get: id => users.get(id) ?? null,
      get contents() { return [...users.values()]; },
      get activeGM() { return users.get(activeGMId) ?? null; }
    },
    settings: {
      register(_moduleId, key, options) {
        const storageKey = `fantasy-forge.${key}`;
        if (!settings.has(storageKey)) {
          settings.set(storageKey, structuredClone(options.default));
        }
      },
      registerMenu() {},
      get(_moduleId, key) {
        return structuredClone(settings.get(`fantasy-forge.${key}`));
      },
      async set(_moduleId, key, value) {
        await new Promise(resolve => setTimeout(resolve, 2));
        settings.set(`fantasy-forge.${key}`, structuredClone(value));
        return value;
      }
    },
    socket: {
      on(channel, callback) { socketListeners.set(channel, callback); },
      emit(channel, message) { socketEvents.push({ channel, message: structuredClone(message) }); }
    }
  };

  Object.defineProperty(gm, "isActiveGM", {
    get: () => activeGMId === gm.id
  });

  const sandbox = {
    Hooks: {
      once(name, callback) { onceHandlers.set(name, callback); },
      on() {}
    },
    CONFIG: { queries: {} },
    foundry: {
      applications: {
        api: {
          ApplicationV2: class ApplicationV2 {},
          HandlebarsApplicationMixin: Base => Base
        }
      },
      utils: {
        saveDataToFile(data, type, filename) {
          savedFiles.push({ data, type, filename });
        }
      }
    },
    game,
    window: {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      devicePixelRatio: 1,
      navigator: { userAgent: "Fantasy Forge regression harness", language: "ru-RU" },
      innerWidth: 1400,
      innerHeight: 900
    },
    ui: { notifications: { error() {}, warn() {}, info() {} }, windows: {} },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "main.js" });

  return {
    sandbox,
    game,
    settings,
    socketEvents,
    savedFiles,
    ui: sandbox.ui,
    async start() {
      await onceHandlers.get("init")();
      await onceHandlers.get("ready")();
    },
    setActiveGM(id) { activeGMId = id; },
    addUser(user) { users.set(user.id, user); }
  };
}


test("no call references the removed persistPrivateProgressMap helper", () => {
  assert.equal(source.includes("persistPrivateProgressMap"), false);
});

test("reveal requests trust Foundry query sender, not a requester id in payload", async () => {
  const runtime = createRuntimeHarness();
  await runtime.start();
  const reveal = runtime.sandbox.CONFIG.queries["fantasy-forge.revealCell"];

  await assert.rejects(
    reveal({ x: 2, y: 3, material: "iron", requester: "player-1" }, {}),
    /Не удалось подтвердить активного пользователя/
  );

  const state = await reveal(
    { x: 2, y: 3, material: "iron", requester: "fake-user" },
    { sender: { id: "player-1" } }
  );
  assert.equal(state.openedByMaterial.iron["2,3"].x, 2);
  assert.equal(state.openedByMaterial.iron["2,3"].y, 3);
  const privateMap = runtime.game.settings.get("fantasy-forge", "gmPrivateGridData");
  assert.deepEqual(privateMap.progressByUser["player-1"].iron, [302]);
  assert.equal(runtime.game.settings.get("fantasy-forge", "sharedGridState").revision, 1);
});

test("simultaneous reveals are serialized and never overwrite each other", async () => {
  const runtime = createRuntimeHarness();
  await runtime.start();
  const reveal = runtime.sandbox.CONFIG.queries["fantasy-forge.revealCell"];
  const sender = { sender: { id: "player-1" } };

  const [first, second] = await Promise.all([
    reveal({ x: 10, y: 11, material: "iron" }, sender),
    reveal({ x: 12, y: 13, material: "iron" }, sender)
  ]);

  const privateMap = runtime.game.settings.get("fantasy-forge", "gmPrivateGridData");
  assert.deepEqual(privateMap.progressByUser["player-1"].iron, [1110, 1312]);
  assert.equal(privateMap.progressRevision, 2);
  assert.ok(first.revision <= second.revision || second.revision <= first.revision);

  const repeated = await reveal({ x: 10, y: 11, material: "iron" }, sender);
  assert.equal(repeated.revision, 2);
  assert.equal(runtime.socketEvents.length, 2);
  assert.deepEqual(runtime.socketEvents.map(event => event.message), [
    { type: "grid-updated" },
    { type: "grid-updated" }
  ]);
});

test("state query returns only sanitized discoveries and rejects unauthenticated callers", async () => {
  const runtime = createRuntimeHarness();
  await runtime.start();
  const getState = runtime.sandbox.CONFIG.queries["fantasy-forge.getGridState"];
  const reveal = runtime.sandbox.CONFIG.queries["fantasy-forge.revealCell"];

  await reveal({ x: 4, y: 5, material: "iron" }, { sender: "player-1" });
  await assert.rejects(getState({}, {}), /Не удалось подтвердить активного пользователя/);

  const publicState = await getState({}, { sender: "player-1" });
  const privateSeed = runtime.settings.get("fantasy-forge.gmPrivateGridSeed");
  assert.ok(privateSeed);
  assert.equal("seed" in publicState, false);
  assert.equal(JSON.stringify(publicState).includes(privateSeed), false);
  assert.deepEqual(Object.keys(publicState.openedByMaterial.iron), ["4,5"]);
});

test("an inactive GM client cannot answer queries as the authority", async () => {
  const runtime = createRuntimeHarness();
  await runtime.start();
  const getState = runtime.sandbox.CONFIG.queries["fantasy-forge.getGridState"];

  const secondGM = { id: "gm-2", active: true, isGM: true, isBanned: false, isActiveGM: true };
  runtime.addUser(secondGM);
  runtime.setActiveGM("gm-2");

  await assert.rejects(
    getState({}, { sender: "player-1" }),
    /текущий активный GM/
  );
});


test("camouflage generator creates broad deterministic color patches", () => {
  const colors = new Map();
  const resolve = grid.createPatchColorResolver("camo-seed", "iron");
  for (let y = 0; y < 100; y++) {
    for (let x = 0; x < 100; x++) {
      const index = resolve(x, y);
      colors.set(index, (colors.get(index) || 0) + 1);
    }
  }
  assert.ok(colors.size >= 3, "the map should use several palette colors");
  assert.ok([...colors.values()].every(count => count > 100), "colors should occupy broad areas");
  assert.equal(resolve(25, 30), grid.createPatchColorResolver("camo-seed", "iron")(25, 30));
});

test("seed change can either keep or reset every material's open cells", () => {
  const original = grid.sanitizePublicState({
    revision: 12,
    openedByMaterial: {
      iron: { "1,2": { x: 1, y: 2, color: "#00ff00", result: "A", itemType: "sword" } },
      steel: { "9,8": { x: 9, y: 8, color: "#00ff00", result: "B", itemType: "axe" } }
    }
  });
  const kept = plain(grid.buildPublicStateAfterSeedChange(original, false));
  assert.equal(grid.countOpenedCells(kept), 2);
  assert.equal(kept.revision, 12);

  const reset = plain(grid.buildPublicStateAfterSeedChange(original, true));
  assert.equal(grid.countOpenedCells(reset), 0);
  assert.equal(reset.revision, 13);
});


test("100x100 board geometry always uses square cells and centers the board", () => {
  const wide = grid.getSquareGridGeometry(650, 322);
  assert.equal(wide.cellSize, 3.22);
  assert.equal(wide.boardSize, 322);
  assert.equal(wide.originX, 164);
  assert.equal(wide.originY, 0);

  const tall = grid.getSquareGridGeometry(320, 700);
  assert.equal(tall.cellSize, 3.2);
  assert.equal(tall.boardSize, 320);
  assert.equal(tall.originX, 0);
  assert.equal(tall.originY, 190);
});


test("generation settings are clamped and invalid profiles fall back safely", () => {
  const settings = plain(grid.normalizeGenerationSettings({
    profile: "not-a-profile", patchScale: 999, edgeRoughness: -10,
    edgeDetail: 99, detailScale: 1, stretch: 9, colorCount: 1
  }));
  assert.deepEqual(settings, {
    profile: "classic", patchScale: 36, edgeRoughness: 0,
    edgeDetail: 8, detailScale: 4, stretch: 3, colorCount: 2
  });
});

test("profile presets produce deterministic but distinct maps", () => {
  const presets = ["classic", "soft", "rugged", "ridges"];
  const signatures = presets.map(profile => {
    const resolve = grid.createPatchColorResolver("profile-seed", "iron", {
      profile, patchScale: 18, edgeRoughness: 5.5,
      edgeDetail: 0, detailScale: 10, stretch: 1, colorCount: 4
    });
    let signature = "";
    for (let y = 0; y < 100; y += 2) {
      for (let x = 0; x < 100; x += 2) signature += resolve(x, y);
    }
    return signature;
  });
  assert.equal(new Set(signatures).size, 4);
});

test("private grid normalisation preserves generation settings and uses them for hidden cells", () => {
  const settings = {
    profile: "ridges", patchScale: 27, edgeRoughness: 7.5,
    edgeDetail: 2, detailScale: 8, stretch: 1.4, colorCount: 3
  };
  const map = grid.normalizePrivateMap({
    seed: "saved-generation-seed", generation: settings, overridesByMaterial: {}
  }, "saved-generation-seed");
  assert.deepEqual(plain(map.generation), settings);
  const actual = plain(grid.getCellFromPrivateMap(map, "iron", 40, 55));
  const expected = plain(grid.generateCell("saved-generation-seed", "iron", 40, 55, settings));
  assert.deepEqual(actual, expected);
});

test("preview resolver and generated cells use the same selected settings", () => {
  const settings = {
    profile: "rugged", patchScale: 14, edgeRoughness: 9,
    edgeDetail: 3, detailScale: 6, stretch: 1.2, colorCount: 3
  };
  const resolver = grid.createPatchColorResolver("preview-seed", "steel", settings);
  const palette = ["#5bc0de", "#8da8b8", "#d2e0e8", "#4d7186"];
  for (const point of [[0, 0], [14, 29], [55, 62], [99, 99]]) {
    const cell = grid.generateCell("preview-seed", "steel", point[0], point[1], settings);
    assert.equal(cell.color, palette[resolver(point[0], point[1])]);
  }
});


test("GM preview paints a full 100x100 sample and returns the normalized selected settings", () => {
  let fillCalls = 0;
  const context = {
    fillStyle: "",
    imageSmoothingEnabled: true,
    setTransform() {},
    clearRect() {},
    fillRect() { fillCalls++; }
  };
  const canvas = {
    width: 0,
    height: 0,
    clientWidth: 240,
    getContext() { return context; }
  };
  const settings = {
    profile: "soft", patchScale: 24, edgeRoughness: 4.5,
    edgeDetail: 2, detailScale: 12, stretch: 1.3, colorCount: 3
  };
  const preview = grid.renderPatternPreview(canvas, "preview-seed", "iron", settings);
  assert.equal(canvas.width, 240);
  assert.equal(canvas.height, 240);
  assert.ok(fillCalls >= 10000, "preview should render all grid cells");
  assert.deepEqual(plain(preview.settings), settings);
  assert.equal(preview.seed, "preview-seed");
  assert.equal(preview.materialId, "iron");
});


test("patch size minimum is four cells", () => {
  assert.equal(grid.normalizeGenerationSettings({ patchScale: 1 }).patchScale, 4);
});

test("custom material palette is stored privately and generated cells retain a semantic color index", () => {
  const palette = ["#112233", "#445566", "#778899", "#aabbcc"];
  const map = grid.normalizePrivateMap({
    seed: "palette-seed",
    paletteByMaterial: { iron: palette },
    overridesByMaterial: {}
  }, "palette-seed");
  assert.deepEqual(plain(grid.getMaterialPalette(map, "iron")), palette);
  const cell = grid.getCellFromPrivateMap(map, "iron", 25, 30);
  assert.ok(Number.isInteger(cell.colorIndex));
  assert.equal(cell.color, palette[cell.colorIndex]);
});

test("full private grid snapshot contains exactly 10,000 cells", () => {
  const map = grid.normalizePrivateMap({
    seed: "gm-private-seed",
    overridesByMaterial: {}
  }, "gm-private-seed");
  const snapshot = grid.buildPrivateGridSnapshot(map, "iron");
  assert.equal(Object.keys(snapshot).length, 10000);
  assert.ok(snapshot["0,0"]);
  assert.ok(snapshot["99,99"]);
});

test("brush stamps preserve semantic palette indices and stay within the grid", () => {
  const palette = ["#101010", "#202020", "#303030", "#404040"];
  const map = grid.normalizePrivateMap({
    seed: "brush-seed",
    paletteByMaterial: { iron: palette },
    overridesByMaterial: {}
  }, "brush-seed");
  const painted = grid.applyBrushStamp(map, "iron", 1, 1, 3, 2);
  assert.ok(painted.overridesByMaterial.iron["0,0"]);
  assert.ok(painted.overridesByMaterial.iron["1,1"]);
  assert.ok(painted.overridesByMaterial.iron["2,2"]);
  assert.equal(painted.overridesByMaterial.iron["0,0"].color, palette[2]);
  assert.equal(painted.overridesByMaterial.iron["0,0"].colorIndex, 2);
  assert.equal(Object.keys(painted.overridesByMaterial.iron).length, 9);
  assert.equal(map.overridesByMaterial.iron["0,0"], undefined);
});

test("private brush paint does not create public opened cells", () => {
  const map = grid.normalizePrivateMap({
    seed: "private-brush",
    overridesByMaterial: {}
  }, "private-brush");
  const painted = grid.applyBrushStamp(map, "iron", 15, 15, 1, 1);
  const publicState = grid.sanitizePublicState({ revision: 0, openedByMaterial: {} });
  assert.equal(publicState.openedByMaterial.iron["15,15"], undefined);
  assert.equal(painted.overridesByMaterial.iron["15,15"].colorIndex, 1);
});


test("reusing the same seed retains sparse GM brush overrides", () => {
  const palette = ["#101010", "#202020", "#303030", "#404040"];
  const original = grid.normalizePrivateMap({
    seed: "repeat-seed",
    paletteByMaterial: { iron: palette },
    overridesByMaterial: {}
  }, "repeat-seed");
  const painted = grid.applyBrushStamp(original, "iron", 25, 25, 1, 2);
  const regeneratedSameSeed = grid.normalizePrivateMap({
    seed: "repeat-seed",
    paletteByMaterial: { iron: palette },
    overridesByMaterial: painted.overridesByMaterial
  }, "repeat-seed");
  assert.equal(regeneratedSameSeed.overridesByMaterial.iron["25,25"].colorIndex, 2);
});

test("brush palette can be restricted to active colors without losing their stable indices", () => {
  const palette = ["#101010", "#202020", "#303030", "#404040"];
  const map = grid.normalizePrivateMap({
    seed: "two-colors",
    generation: { colorCount: 2 },
    paletteByMaterial: { iron: palette },
    overridesByMaterial: {}
  }, "two-colors");
  const activeColors = grid.getMaterialPalette(map, "iron").slice(0, map.generation.colorCount);
  assert.deepEqual(plain(activeColors), palette.slice(0, 2));
});


test("already-open public cells are detected without mutating state", () => {
  const state = grid.sanitizePublicState({
    revision: 3,
    openedByMaterial: {
      iron: { "8,9": { x: 8, y: 9, color: "#ffffff", result: "Found", itemType: "sword" } }
    }
  });
  assert.equal(grid.isCellAlreadyOpened(state, "iron", 8, 9), true);
  assert.equal(grid.isCellAlreadyOpened(state, "steel", 8, 9), false);
  assert.equal(grid.isCellAlreadyOpened(state, "iron", 9, 8), false);
  assert.equal(grid.isCellAlreadyOpened(state, "unknown", 8, 9), false);
  assert.equal(state.revision, 3);
  assert.equal(grid.countOpenedCells(state), 1);
});

test("repeated GM reveal of an already publicly opened cell is a true no-op", async () => {
  const runtime = createRuntimeHarness();
  await runtime.start();
  const reveal = runtime.sandbox.CONFIG.queries["fantasy-forge.revealCell"];
  const sender = { sender: { id: "gm-1" } };

  const first = await reveal({ x: 22, y: 23, material: "iron" }, sender);
  assert.equal(first.revision, 1);
  assert.equal(runtime.socketEvents.length, 1);

  const repeated = await reveal({ x: 22, y: 23, material: "iron" }, sender);
  assert.equal(repeated.revision, 1);
  const privateMap = runtime.game.settings.get("fantasy-forge", "gmPrivateGridData");
  assert.deepEqual(privateMap.progressByUser["gm-1"].iron, [2322]);
  assert.equal(runtime.game.settings.get("fantasy-forge", "sharedGridState").revision, 1);
  assert.equal(runtime.socketEvents.length, 1);
});

test("simultaneous duplicate reveals for the same cell emit only one public update", async () => {
  const runtime = createRuntimeHarness();
  await runtime.start();
  const reveal = runtime.sandbox.CONFIG.queries["fantasy-forge.revealCell"];
  const sender = { sender: { id: "gm-1" } };

  const [first, second] = await Promise.all([
    reveal({ x: 31, y: 32, material: "steel" }, sender),
    reveal({ x: 31, y: 32, material: "steel" }, sender)
  ]);

  const saved = runtime.game.settings.get("fantasy-forge", "sharedGridState");
  const privateMap = runtime.game.settings.get("fantasy-forge", "gmPrivateGridData");
  assert.equal(saved.revision, 1);
  assert.deepEqual(privateMap.progressByUser["gm-1"].steel, [3231]);
  assert.equal(runtime.socketEvents.length, 1);
  assert.equal(first.revision, 1);
  assert.equal(second.revision, 1);
});

test("two players opening the same cell concurrently each receive the same result in their own profile", async () => {
  const runtime = createRuntimeHarness();
  runtime.addUser({ id: "player-2", active: true, isGM: false, isBanned: false });
  await runtime.start();
  const reveal = runtime.sandbox.CONFIG.queries["fantasy-forge.revealCell"];

  const [first, second] = await Promise.all([
    reveal({ x: 31, y: 32, material: "steel" }, { sender: { id: "player-1" } }),
    reveal({ x: 31, y: 32, material: "steel" }, { sender: { id: "player-2" } })
  ]);

  const privateMap = runtime.game.settings.get("fantasy-forge", "gmPrivateGridData");
  assert.deepEqual(privateMap.progressByUser["player-1"].steel, [3231]);
  assert.deepEqual(privateMap.progressByUser["player-2"].steel, [3231]);
  assert.equal(privateMap.progressRevision, 2);
  assert.equal(runtime.socketEvents.length, 2);
  assert.equal(first.openedByMaterial.steel["31,32"].result, second.openedByMaterial.steel["31,32"].result);
  assert.equal(first.userId, "player-1");
  assert.equal(second.userId, "player-2");
});


test("GM private full-grid view ignores ordinary public-reveal clicks", () => {
  const hiddenCellState = grid.sanitizePublicState({ revision: 0, openedByMaterial: {} });
  assert.equal(grid.shouldIgnoreRevealClick({
    isActiveGM: true, privateGridVisible: true, brushMode: false,
    publicState: hiddenCellState, materialId: "iron", x: 4, y: 5
  }), true);
  assert.equal(grid.shouldIgnoreRevealClick({
    isActiveGM: true, privateGridVisible: false, brushMode: true,
    publicState: hiddenCellState, materialId: "iron", x: 4, y: 5
  }), true);
  assert.equal(grid.shouldIgnoreRevealClick({
    isActiveGM: false, privateGridVisible: false, brushMode: false,
    publicState: hiddenCellState, materialId: "iron", x: 4, y: 5
  }), false);
});

test("players and GM do not send a request for a cell already in public state", () => {
  const publicState = grid.sanitizePublicState({
    revision: 1,
    openedByMaterial: {
      iron: { "4,5": { x: 4, y: 5, color: "#ffffff", result: "Found", itemType: "sword" } }
    }
  });
  assert.equal(grid.shouldIgnoreRevealClick({
    isActiveGM: false, privateGridVisible: false, brushMode: false,
    publicState, materialId: "iron", x: 4, y: 5
  }), true);
  assert.equal(grid.shouldIgnoreRevealClick({
    isActiveGM: true, privateGridVisible: false, brushMode: false,
    publicState, materialId: "iron", x: 4, y: 5
  }), true);
});


test("palette and color generation support more than four colors with stable indexes", () => {
  for (const count of [2, 4, 5, 12, 64, 256, 10000]) {
    const settings = grid.normalizeGenerationSettings({ colorCount: count });
    assert.equal(settings.colorCount, count);
    const palette = grid.normalizeMaterialPalette("iron", null, count);
    assert.equal(palette.length, count);
    assert.ok(palette.every(color => /^#[0-9a-f]{6}$/i.test(color)));
    assert.equal(new Set(palette).size, count);
    const map = grid.normalizePrivateMap({
      seedByMaterial: { iron: "many-color-seed" },
      generationByMaterial: { iron: settings },
      paletteByMaterial: { iron: palette },
      overridesByMaterial: {}
    }, "fallback-seed");
    const cell = grid.getCellFromPrivateMap(map, "iron", 44, 58);
    assert.ok(Number.isInteger(cell.colorIndex));
    assert.ok(cell.colorIndex >= 0 && cell.colorIndex < count);
    assert.equal(cell.color, palette[cell.colorIndex]);
  }
});

test("extended palette colors remain deterministic and do not duplicate default slots", () => {
  const a = grid.normalizeMaterialPalette("steel", null, 24);
  const b = grid.normalizeMaterialPalette("steel", null, 24);
  assert.deepEqual(plain(a), plain(b));
  assert.equal(new Set(a).size, 24);
  assert.deepEqual(plain(a.slice(0, 4)), ["#5bc0de", "#8da8b8", "#d2e0e8", "#4d7186"]);
});

test("private maps preserve independent seeds, settings, palettes and overrides per material", () => {
  const map = grid.normalizePrivateMap({
    seed: "legacy-shared-seed",
    generation: { colorCount: 4 },
    seedByMaterial: { iron: "iron-seed", steel: "steel-seed" },
    generationByMaterial: {
      iron: { colorCount: 12, patchScale: 14 },
      steel: { colorCount: 7, patchScale: 30 }
    },
    paletteByMaterial: {
      iron: grid.normalizeMaterialPalette("iron", null, 12),
      steel: grid.normalizeMaterialPalette("steel", null, 7)
    },
    overridesByMaterial: {}
  }, "fallback");
  assert.equal(grid.getMaterialSeed(map, "iron"), "iron-seed");
  assert.equal(grid.getMaterialSeed(map, "steel"), "steel-seed");
  assert.equal(grid.getMaterialGeneration(map, "iron").colorCount, 12);
  assert.equal(grid.getMaterialGeneration(map, "steel").colorCount, 7);
  assert.notDeepEqual(
    plain(grid.getCellFromPrivateMap(map, "iron", 10, 20)),
    plain(grid.getCellFromPrivateMap(map, "steel", 10, 20))
  );
});

test("legacy single-seed maps migrate the old seed and settings into each material", () => {
  const map = grid.normalizePrivateMap({
    seed: "legacy-global-seed",
    generation: { profile: "rugged", colorCount: 9 },
    paletteByMaterial: { iron: grid.normalizeMaterialPalette("iron", null, 9) },
    overridesByMaterial: {}
  }, "ignored-fallback");
  for (const material of ["iron", "steel", "silver", "mithril"]) {
    assert.equal(grid.getMaterialSeed(map, material), "legacy-global-seed");
    assert.equal(grid.getMaterialGeneration(map, material).profile, "rugged");
    assert.equal(grid.getMaterialGeneration(map, material).colorCount, 9);
  }
});

test("named material patterns round-trip seed, settings, palette and brush overrides", () => {
  const palette = grid.normalizeMaterialPalette("iron", null, 9);
  const base = grid.normalizePrivateMap({
    seedByMaterial: { iron: "library-seed" },
    generationByMaterial: { iron: { profile: "ridges", colorCount: 9, patchScale: 22 } },
    paletteByMaterial: { iron: palette },
    overridesByMaterial: {}
  }, "fallback");
  const painted = grid.applyBrushStamp(base, "iron", 31, 33, 3, 8);
  const saved = grid.savePatternToLibrary([], painted, "iron", "Frostvein");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, "Frostvein");
  assert.equal(saved[0].seed, "library-seed");
  assert.equal(saved[0].generation.colorCount, 9);
  assert.deepEqual(plain(saved[0].palette), plain(palette));
  assert.equal(saved[0].overrides["31,33"].colorIndex, 8);

  const normalized = grid.normalizePatternLibrary(saved);
  const target = grid.normalizePrivateMap({
    seedByMaterial: { steel: "old-steel-seed" },
    generationByMaterial: { steel: { colorCount: 4 } },
    overridesByMaterial: {}
  }, "old-global");
  const applied = grid.applyLibraryPatternToMaterial(target, normalized[0], "steel");
  assert.equal(grid.getMaterialSeed(applied, "steel"), "library-seed");
  assert.equal(grid.getMaterialGeneration(applied, "steel").colorCount, 9);
  assert.equal(grid.getMaterialPalette(applied, "steel").length, 9);
  assert.equal(applied.overridesByMaterial.steel["31,33"].colorIndex, 8);
  assert.equal(grid.getMaterialSeed(applied, "iron"), grid.getMaterialSeed(target, "iron"));
  assert.equal(grid.getMaterialSeed(applied, "silver"), grid.getMaterialSeed(target, "silver"));
});

test("pattern library requires a name, rejects duplicate names and can delete entries", () => {
  const map = grid.normalizePrivateMap({ seed: "required-name-seed", overridesByMaterial: {} }, "fallback");
  assert.throws(() => grid.savePatternToLibrary([], map, "iron", "   "), /название/);
  const one = grid.savePatternToLibrary([], map, "iron", "Named Pattern");
  assert.throws(() => grid.savePatternToLibrary(one, map, "steel", "Named Pattern"), /таким названием/);
  assert.equal(grid.deletePatternFromLibrary(one, one[0].id).length, 0);
});

test("pattern library rejects malformed entries and safely caps palette and library sizes", () => {
  const malformed = [
    null,
    { name: "", targetType: "material", materialId: "iron", seed: "bad" },
    { name: "bad target", targetType: "material", materialId: "unknown", seed: "bad" }
  ];
  assert.equal(grid.normalizePatternLibrary(malformed).length, 0);
  assert.equal(grid.normalizeGenerationSettings({ colorCount: 9999 }).colorCount, 9999);
  assert.equal(grid.normalizeGenerationSettings({ colorCount: 10001 }).colorCount, 10000);
});


test("generateCell supports extended color counts even when no explicit palette array is passed", () => {
  const count = 18;
  const settings = { profile: "classic", patchScale: 14, colorCount: count };
  const cell = grid.generateCell("direct-extended-palette", "iron", 72, 81, settings);
  const palette = grid.normalizeMaterialPalette("iron", null, count);
  assert.equal(palette.length, count);
  assert.ok(Number.isInteger(cell.colorIndex));
  assert.ok(cell.colorIndex >= 0 && cell.colorIndex < count);
  assert.equal(cell.color, palette[cell.colorIndex]);
});

test("extended palette indexes survive brush save, map normalization and public reveal sanitization", () => {
  const palette = grid.normalizeMaterialPalette("mithril", null, 24);
  const map = grid.normalizePrivateMap({
    seedByMaterial: { mithril: "extended-brush-seed" },
    generationByMaterial: { mithril: { colorCount: 24 } },
    paletteByMaterial: { mithril: palette },
    overridesByMaterial: {}
  }, "fallback");
  const painted = grid.applyBrushStamp(map, "mithril", 20, 21, 1, 21);
  const reloaded = grid.normalizePrivateMap(plain(painted), "fallback");
  const cell = grid.getCellFromPrivateMap(reloaded, "mithril", 20, 21);
  assert.equal(cell.colorIndex, 21);
  assert.equal(cell.color, palette[21]);

  const publicState = grid.sanitizePublicState({
    revision: 1,
    openedByMaterial: { mithril: { "20,21": cell } }
  });
  assert.equal(publicState.openedByMaterial.mithril["20,21"].colorIndex, 21);
  assert.equal(publicState.openedByMaterial.mithril["20,21"].color, palette[21]);
});

test("applying a library pattern to one metal preserves every other metal grid", () => {
  const sourcePalette = grid.normalizeMaterialPalette("iron", null, 11);
  const destinationPalette = grid.normalizeMaterialPalette("steel", null, 6);
  const starting = grid.normalizePrivateMap({
    seedByMaterial: { iron: "iron-before", steel: "steel-stays", silver: "silver-stays" },
    generationByMaterial: {
      iron: { colorCount: 4 },
      steel: { colorCount: 6 },
      silver: { colorCount: 4 }
    },
    paletteByMaterial: { steel: destinationPalette },
    overridesByMaterial: { steel: { "4,5": {
      x: 4, y: 5, color: destinationPalette[2], colorIndex: 2, result: "Kept", itemType: "sword", manual: true
    } } }
  }, "fallback");
  const source = grid.normalizePrivateMap({
    seedByMaterial: { iron: "pattern-seed" },
    generationByMaterial: { iron: { colorCount: 11, profile: "soft" } },
    paletteByMaterial: { iron: sourcePalette },
    overridesByMaterial: {}
  }, "fallback");
  const library = grid.savePatternToLibrary([], source, "iron", "Eleven shades");
  const applied = grid.applyLibraryPatternToMaterial(starting, library[0], "steel");

  assert.equal(grid.getMaterialSeed(applied, "steel"), "pattern-seed");
  assert.equal(grid.getMaterialSeed(applied, "iron"), "iron-before");
  assert.equal(grid.getMaterialSeed(applied, "silver"), "silver-stays");
  assert.equal(grid.getMaterialGeneration(applied, "steel").colorCount, 11);
  assert.equal(grid.getMaterialPalette(applied, "steel").length, 11);
  assert.equal(grid.getMaterialSeed(applied, "steel"), "pattern-seed");
  assert.equal(applied.overridesByMaterial.steel["4,5"], undefined);
  assert.equal(applied.overridesByMaterial.iron["4,5"], undefined);
  assert.equal(grid.getMaterialSeed(applied, "silver"), grid.getMaterialSeed(starting, "silver"));
});


test("10,000 color slots are unique and deterministically addressable", () => {
  const paletteA = grid.normalizeMaterialPalette("iron", null, 10000);
  const paletteB = grid.normalizeMaterialPalette("iron", null, 10000);
  assert.equal(paletteA.length, 10000);
  assert.equal(new Set(paletteA).size, 10000);
  assert.deepEqual(plain(paletteA), plain(paletteB));
  assert.equal(paletteA[0], "#7f858c");
  assert.equal(paletteA[3], "#c1c6cb");
});

test("palette editor pages cover every color exactly once without mounting all fields", () => {
  const count = 10000;
  const pages = [];
  for (let page = 0; page < Math.ceil(count / 64); page++) {
    pages.push(grid.getPalettePageBounds(count, page, 64));
  }
  assert.equal(pages.length, 157);
  assert.equal(pages[0].start, 0);
  assert.equal(pages[0].end, 64);
  assert.equal(pages.at(-1).start, 9984);
  assert.equal(pages.at(-1).end, 10000);
  assert.equal(pages.at(-1).end - pages.at(-1).start, 16);
  assert.equal(pages.reduce((total, page) => total + page.end - page.start, 0), 10000);
  assert.equal(grid.getPalettePageBounds(10000, 999, 64).page, 156);
});

test("extended 10,000th color index survives generator, private map and brush", () => {
  const palette = grid.normalizeMaterialPalette("silver", null, 10000);
  const map = grid.normalizePrivateMap({
    seedByMaterial: { silver: "max-palette-seed" },
    generationByMaterial: { silver: { colorCount: 10000 } },
    paletteByMaterial: { silver: palette },
    overridesByMaterial: {}
  }, "fallback");
  const painted = grid.applyBrushStamp(map, "silver", 10, 10, 1, 9999);
  const reloaded = grid.normalizePrivateMap(plain(painted), "fallback");
  const cell = grid.getCellFromPrivateMap(reloaded, "silver", 10, 10);
  assert.equal(cell.colorIndex, 9999);
  assert.equal(cell.color, palette[9999]);
});


test("resetting one material's public discoveries leaves every other material untouched", () => {
  const original = grid.sanitizePublicState({
    revision: 40,
    openedByMaterial: {
      iron: { "1,1": { x: 1, y: 1, color: "#7f858c", result: "A", itemType: "sword" } },
      steel: { "2,2": { x: 2, y: 2, color: "#5bc0de", result: "B", itemType: "axe" } },
      silver: { "3,3": { x: 3, y: 3, color: "#d9dce2", result: "C", itemType: "shield" } }
    }
  });
  const result = plain(grid.buildPublicStateAfterMaterialSeedChange(original, "steel", true));
  assert.equal(Object.keys(result.openedByMaterial.iron).length, 1);
  assert.equal(Object.keys(result.openedByMaterial.steel).length, 0);
  assert.equal(Object.keys(result.openedByMaterial.silver).length, 1);
  assert.equal(result.revision, 41);
});

test("material reset is a no-op when reset is unchecked or target has no opened cells", () => {
  const original = grid.sanitizePublicState({
    revision: 8,
    openedByMaterial: {
      iron: { "1,1": { x: 1, y: 1, color: "#7f858c", result: "A", itemType: "sword" } }
    }
  });
  const kept = plain(grid.buildPublicStateAfterMaterialSeedChange(original, "iron", false));
  const empty = plain(grid.buildPublicStateAfterMaterialSeedChange(original, "steel", true));
  assert.equal(kept.revision, 8);
  assert.equal(empty.revision, 8);
  assert.equal(Object.keys(kept.openedByMaterial.iron).length, 1);
  assert.equal(Object.keys(empty.openedByMaterial.iron).length, 1);
});

test("palette maximum equals the number of cells and every cell can have a distinct color index", () => {
  const settings = grid.normalizeGenerationSettings({ colorCount: 10000 });
  assert.equal(settings.colorCount, 10000);
  const palette = grid.normalizeMaterialPalette("steel", null, settings.colorCount);
  assert.equal(palette.length, 10000);
  assert.equal(new Set(palette).size, 10000);
  assert.equal(grid.getPalettePageBounds(10000, 156, 64).end, 10000);
});


test("10,000-color generation returns a valid highest-range color index", () => {
  const count = 10000;
  const settings = { profile: "classic", patchScale: 4, colorCount: count };
  const cell = grid.generateCell("full-capacity-seed", "silver", 99, 99, settings);
  const palette = grid.normalizeMaterialPalette("silver", null, count);
  assert.ok(Number.isInteger(cell.colorIndex));
  assert.ok(cell.colorIndex >= 0 && cell.colorIndex < count);
  assert.equal(cell.color, palette[cell.colorIndex]);
});


test("individual colour names are normalized, material-scoped and default per palette index", () => {
  assert.equal(grid.normalizeColorName(" Железо   красное ", 0), "Железо красное");
  assert.equal(grid.normalizeColorName("", 2), "Цвет 3");
  assert.equal(grid.normalizeColorName("x".repeat(80), 0).length, 48);
  const legacy = grid.normalizePrivateMap({ seed: "legacy-colour-name-seed" }, "legacy-colour-name-seed");
  assert.equal(grid.getMaterialColorName(legacy, "iron", 0), "Цвет 1");
  const renamed = grid.setMaterialColorName(legacy, "iron", 0, "Руда железа");
  assert.equal(grid.getMaterialColorName(renamed, "iron", 0), "Руда железа");
  assert.equal(grid.getMaterialColorName(renamed, "iron", 1), "Цвет 2");
  assert.equal(grid.getMaterialColorName(renamed, "steel", 0), "Цвет 1");
  const serialized = grid.normalizePrivateMap(plain(renamed), "legacy-colour-name-seed");
  assert.equal(grid.getMaterialColorName(serialized, "iron", 0), "Руда железа");
  assert.deepEqual(plain(grid.getMaterialColorNames(serialized, "iron").slice(0, 3)),
    ["Руда железа", "Цвет 2", "Цвет 3"]);
});

test("a new seed clears manual brush overrides for the selected material only", () => {
  const palette = grid.normalizeMaterialPalette("iron", null, 4);
  const starting = grid.normalizePrivateMap({
    seedByMaterial: { iron: "old-seed", steel: "steel-seed" },
    generationByMaterial: {
      iron: { profile: "classic", colorCount: 4 },
      steel: { profile: "soft", colorCount: 4 }
    },
    paletteByMaterial: { iron: palette, steel: grid.normalizeMaterialPalette("steel", null, 4) },
    overridesByMaterial: {
      iron: { "4,5": { x: 4, y: 5, color: "#ff0000", colorIndex: 2, result: "Brush mark", itemType: "sword", manual: true } },
      steel: { "2,3": { x: 2, y: 3, color: "#00ff00", colorIndex: 1, result: "Steel mark", itemType: "axe", manual: true } }
    }
  }, "fallback");
  const replaced = grid.replaceMaterialGrid(starting, "iron", {
    seed: "new-seed",
    generation: { profile: "classic", colorCount: 4 },
    palette,
    colorNames: { "2": "Руда" }
  });
  assert.equal(replaced.changed, true);
  assert.deepEqual(plain(replaced.map.overridesByMaterial.iron), {});
  assert.equal(replaced.map.overridesByMaterial.steel["2,3"].result, "Steel mark");
  assert.equal(grid.getMaterialSeed(replaced.map, "iron"), "new-seed");
  assert.equal(grid.getMaterialColorName(replaced.map, "iron", 2), "Руда");
});

test("manual brush overrides are also cleared when generation settings or palette changes", () => {
  const palette = grid.normalizeMaterialPalette("iron", null, 4);
  const withBrush = grid.normalizePrivateMap({
    seed: "same-seed",
    generation: { profile: "classic", colorCount: 4 },
    paletteByMaterial: { iron: palette },
    overridesByMaterial: {
      iron: { "10,10": { x: 10, y: 10, color: "#ff0000", colorIndex: 1, result: "Painted", itemType: "sword", manual: true } }
    }
  }, "same-seed");
  const changedSettings = grid.replaceMaterialGrid(withBrush, "iron", {
    seed: "same-seed",
    generation: { profile: "rugged", colorCount: 4 },
    palette,
    colorNames: {}
  });
  assert.equal(changedSettings.changed, true);
  assert.deepEqual(plain(changedSettings.map.overridesByMaterial.iron), {});

  const preserved = grid.replaceMaterialGrid(withBrush, "iron", {
    seed: "same-seed",
    generation: { profile: "classic", colorCount: 4 },
    palette,
    colorNames: { "1": "Оттенок" }
  });
  assert.equal(preserved.changed, false);
  assert.equal(preserved.map.overridesByMaterial.iron["10,10"].result, "Painted");
  assert.equal(grid.getMaterialColorName(preserved.map, "iron", 1), "Оттенок");
});

test("applying a new grid refreshes already revealed cell results to the new seed", () => {
  const oldMap = grid.normalizePrivateMap({ seed: "old-map-seed" }, "old-map-seed");
  const nextMap = grid.replaceMaterialGrid(oldMap, "iron", {
    seed: "new-map-seed",
    generation: { profile: "classic", colorCount: 4 },
    palette: grid.normalizeMaterialPalette("iron", null, 4)
  }).map;
  const openedByMaterial = { iron: {} };
  for (let x = 0; x < 12; x++) {
    const cell = grid.getCellFromPrivateMap(oldMap, "iron", x, 20);
    openedByMaterial.iron[x + ",20"] = cell;
  }
  const oldState = grid.sanitizePublicState({ revision: 25, openedByMaterial });
  const updated = plain(grid.rebuildOpenedCellsForMaterial(oldState, nextMap, "iron"));
  assert.equal(Object.keys(updated.openedByMaterial.iron).length, 12);
  for (let x = 0; x < 12; x++) {
    assert.deepEqual(
      plain(updated.openedByMaterial.iron[x + ",20"]),
      plain(grid.getCellFromPrivateMap(nextMap, "iron", x, 20))
    );
  }
  assert.equal(updated.revision, 26);
});

test("brush colour choices include only palette indices present on the generated grid", () => {
  const map = grid.normalizePrivateMap({
    seed: "used-colour-index-seed",
    generation: { profile: "classic", colorCount: 4 }
  }, "used-colour-index-seed");
  const used = grid.getUsedPaletteIndices(map, "iron");
  assert.ok(used.length >= 1 && used.length <= 4);
  assert.deepEqual(plain(used), [...new Set(used)].sort((a, b) => a - b));
  for (const index of used) {
    let found = false;
    for (let y = 0; y < 100 && !found; y++) {
      for (let x = 0; x < 100; x++) {
        const cell = grid.getCellFromPrivateMap(map, "iron", x, y);
        if (cell.colorIndex === index) { found = true; break; }
      }
    }
    assert.ok(found, "each listed color must exist on the grid");
  }
});


test("player progress is isolated by authenticated user id", () => {
  const base = grid.normalizePrivateMap({ seed: "player-profile-seed" }, "player-profile-seed");
  const one = grid.setUserProgressCells(base, "player-1", "iron", [2, 102, 202], "open").map;
  const two = grid.setUserProgressCells(one, "player-2", "iron", [3, 103], "open").map;
  assert.equal(grid.countUserProgressCells(two, "player-1", "iron"), 3);
  assert.equal(grid.countUserProgressCells(two, "player-2", "iron"), 2);
  assert.equal(grid.countAllProgressCells(two, "iron"), 5);
  const firstView = plain(grid.buildUserProgressView(two, "player-1"));
  const secondView = plain(grid.buildUserProgressView(two, "player-2"));
  assert.deepEqual(Object.keys(firstView.openedByMaterial.iron).sort(), ["2,0", "2,1", "2,2"]);
  assert.deepEqual(Object.keys(secondView.openedByMaterial.iron).sort(), ["3,0", "3,1"]);
  assert.equal(firstView.userId, "player-1");
  assert.equal(secondView.userId, "player-2");
});

test("GM can close selected player's cells without affecting other profiles", () => {
  const base = grid.normalizePrivateMap({ seed: "player-close-seed" }, "player-close-seed");
  const one = grid.setUserProgressCells(base, "player-1", "iron", [0, 1, 2], "open").map;
  const two = grid.setUserProgressCells(one, "player-2", "iron", [0, 1], "open").map;
  const closed = grid.setUserProgressCells(two, "player-1", "iron", [1], "close").map;
  assert.deepEqual(plain(closed.progressByUser["player-1"].iron), [0, 2]);
  assert.deepEqual(plain(closed.progressByUser["player-2"].iron), [0, 1]);
  assert.equal(grid.setUserProgressCells(closed, "player-1", "iron", [1], "close").changed, false);
});

test("copying progress replaces the target profile but leaves the source and other players unchanged", () => {
  const base = grid.normalizePrivateMap({ seed: "progress-copy-seed" }, "progress-copy-seed");
  const one = grid.setUserProgressCells(base, "player-1", "iron", [1, 4], "open").map;
  const two = grid.setUserProgressCells(one, "player-1", "steel", [7], "open").map;
  const three = grid.setUserProgressCells(two, "player-2", "iron", [9], "open").map;
  const four = grid.setUserProgressCells(three, "player-3", "silver", [10], "open").map;
  const copied = grid.copyUserProgress(four, "player-1", "player-2");
  assert.equal(copied.changed, true);
  assert.deepEqual(plain(copied.map.progressByUser["player-1"]), {
    iron: [1, 4], steel: [7]
  });
  assert.deepEqual(plain(copied.map.progressByUser["player-2"]), {
    iron: [1, 4], steel: [7]
  });
  assert.deepEqual(plain(copied.map.progressByUser["player-3"]), { silver: [10] });
  assert.throws(() => grid.copyUserProgress(four, "player-1", "player-1"), /двух разных пользователей/);
});

test("legacy shared discoveries are migrated once to all existing user profiles", () => {
  const base = grid.normalizePrivateMap({ seed: "legacy-shared-migration" }, "legacy-shared-migration");
  const legacy = grid.sanitizePublicState({
    revision: 81,
    openedByMaterial: {
      iron: {
        "3,4": { x: 3, y: 4, color: "#7f858c", result: "Legacy A", itemType: "sword" },
        "7,8": { x: 7, y: 8, color: "#a7b0b8", result: "Legacy B", itemType: "axe" }
      },
      steel: {
        "2,1": { x: 2, y: 1, color: "#5bc0de", result: "Legacy C", itemType: "mace" }
      }
    }
  });
  const migrated = grid.migrateLegacySharedProgress(base, legacy, ["gm-1", "player-1", "player-2"]);
  assert.equal(migrated.progressSchemaVersion, 1);
  for (const id of ["gm-1", "player-1", "player-2"]) {
    assert.deepEqual(plain(migrated.progressByUser[id].iron), [403, 807]);
    assert.deepEqual(plain(migrated.progressByUser[id].steel), [102]);
  }
  const once = grid.migrateLegacySharedProgress(migrated, { openedByMaterial: {} }, ["late-player"]);
  assert.equal(once.progressByUser["late-player"], undefined);
  assert.equal(grid.countAllProgressCells(migrated), 9);
});

test("individual colour names survive named pattern save, normalization and apply", () => {
  const base = grid.normalizePrivateMap({ seed: "pattern-colour-names" }, "pattern-colour-names");
  const named = grid.setMaterialColorName(base, "iron", 0, "Железная руда");
  const namedAgain = grid.setMaterialColorName(named, "iron", 2, "Серебристый блеск");
  const saved = grid.savePatternToLibrary([], namedAgain, "iron", "Named colours");
  assert.equal(saved[0].colorNames["0"], "Железная руда");
  assert.equal(saved[0].colorNames["2"], "Серебристый блеск");
  const normalized = grid.normalizePatternLibrary(saved);
  const target = grid.normalizePrivateMap({ seed: "target-colour-name-seed" }, "target-colour-name-seed");
  const applied = grid.applyLibraryPatternToMaterial(target, normalized[0], "steel");
  assert.equal(grid.getMaterialColorName(applied, "steel", 0), "Железная руда");
  assert.equal(grid.getMaterialColorName(applied, "steel", 2), "Серебристый блеск");
  assert.equal(grid.getMaterialColorName(applied, "iron", 0), "Цвет 1");
});

test("player-facing progress view contains only one user's discoveries and no GM private map data", () => {
  const base = grid.normalizePrivateMap({ seed: "only-own-progress-view" }, "only-own-progress-view");
  const one = grid.setUserProgressCells(base, "player-1", "iron", [12, 24], "open").map;
  const two = grid.setUserProgressCells(one, "player-2", "steel", [90], "open").map;
  const view = grid.buildUserProgressView(two, "player-1");
  assert.deepEqual(Object.keys(view.openedByMaterial.iron).sort(), ["12,0", "24,0"]);
  assert.equal(Object.keys(view.openedByMaterial.steel).length, 0);
  assert.equal("seed" in view, false);
  assert.equal(JSON.stringify(view).includes(grid.getMaterialSeed(two, "iron")), false);
  assert.equal("progressByUser" in view, false);
});


test("resetting a material clears that material for every player but preserves their other materials", () => {
  const base = grid.normalizePrivateMap({ seed: "progress-material-reset" }, "progress-material-reset");
  const one = grid.setUserProgressCells(base, "player-1", "iron", [1, 2], "open").map;
  const two = grid.setUserProgressCells(one, "player-1", "steel", [3], "open").map;
  const three = grid.setUserProgressCells(two, "player-2", "iron", [4, 5], "open").map;
  const four = grid.setUserProgressCells(three, "player-2", "silver", [6], "open").map;
  const beforeRevision = four.progressRevision;
  const result = grid.resetUserProgressForMaterial(four, "iron");
  assert.equal(result.changed, true);
  assert.equal(result.map.progressRevision, beforeRevision + 1);
  assert.equal(grid.countUserProgressCells(result.map, "player-1", "iron"), 0);
  assert.equal(grid.countUserProgressCells(result.map, "player-2", "iron"), 0);
  assert.deepEqual(plain(result.map.progressByUser["player-1"]), { steel: [3] });
  assert.deepEqual(plain(result.map.progressByUser["player-2"]), { silver: [6] });
  assert.equal(grid.resetUserProgressForMaterial(result.map, "iron").changed, false);
});


test("live progress updates redraw changed cells immediately and use full redraw for closes", () => {
  const runtime = createRuntimeHarness();
  const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
  const base = grid.normalizePrivateMap({ seed: "live-redraw-seed" }, "live-redraw-seed");
  App.sharedState = grid.buildUserProgressView(base, "player-1");
  App.gmViewUserId = null;

  const partialDraws = [];
  let fullDraws = 0;
  let labelUpdates = 0;
  const canvas = {};
  const app = Object.create(App.prototype);
  app.element = { querySelector: selector => selector === "#forge-grid-canvas" ? canvas : null };
  app._material = "iron";
  app._gmRevealAll = false;
  app._drawCells = cells => partialDraws.push(cells);
  app._draw = () => { fullDraws++; };
  app._updateLabels = () => { labelUpdates++; };
  runtime.ui.windows.forge = app;

  const opened = grid.setUserProgressCells(base, "player-1", "iron", [404], "open").map;
  App.updateSharedState(grid.buildUserProgressView(opened, "player-1"));
  assert.equal(partialDraws.length, 1);
  assert.equal(partialDraws[0].length, 1);
  assert.equal(partialDraws[0][0].x, 4);
  assert.equal(partialDraws[0][0].y, 4);
  assert.equal(fullDraws, 0);
  assert.equal(labelUpdates, 1);

  const closed = grid.setUserProgressCells(opened, "player-1", "iron", [404], "close").map;
  App.updateSharedState(grid.buildUserProgressView(closed, "player-1"));
  assert.equal(fullDraws, 1);
  assert.equal(labelUpdates, 2);
});



test("GM-only progress scope updates every GM profile but never a player profile", () => {
  const base = grid.normalizePrivateMap({ seed: "gm-scope-seed" }, "gm-scope-seed");
  const result = grid.setProgressForUsers(base, ["gm-1", "gm-2"], "iron", [12, 13], "open");
  assert.equal(result.changed, true);
  assert.deepEqual(plain(result.map.progressByUser["gm-1"].iron), [12, 13]);
  assert.deepEqual(plain(result.map.progressByUser["gm-2"].iron), [12, 13]);
  assert.equal(result.map.progressByUser["player-1"], undefined);
  assert.equal(grid.countAllProgressCells(result.map, "iron"), 4);
});

test("GM plus players scope updates every existing profile in one progress revision", () => {
  const base = grid.normalizePrivateMap({ seed: "all-scope-seed" }, "all-scope-seed");
  const profiles = ["gm-1", "gm-2", "player-1", "player-2"];
  const result = grid.setProgressForUsers(base, profiles, "steel", [201, 202, 203], "open");
  assert.equal(result.changed, true);
  assert.equal(result.map.progressRevision, base.progressRevision + 1);
  for (const id of profiles) {
    assert.deepEqual(plain(result.map.progressByUser[id].steel), [201, 202, 203]);
  }
  assert.equal(grid.countAllProgressCells(result.map, "steel"), 12);
});

test("GM scope close removes the same cells from all selected GM or world profiles", () => {
  const base = grid.normalizePrivateMap({ seed: "scope-close-seed" }, "scope-close-seed");
  const all = grid.setProgressForUsers(base, ["gm-1", "gm-2", "player-1"], "iron", [11, 12, 13], "open").map;
  const closed = grid.setProgressForUsers(all, ["gm-1", "gm-2"], "iron", [12], "close");
  assert.deepEqual(plain(closed.map.progressByUser["gm-1"].iron), [11, 13]);
  assert.deepEqual(plain(closed.map.progressByUser["gm-2"].iron), [11, 13]);
  assert.deepEqual(plain(closed.map.progressByUser["player-1"].iron), [11, 12, 13]);
});

test("schematic player overlay counts the union of player cells and excludes GM profiles", () => {
  const base = grid.normalizePrivateMap({ seed: "player-overlay-seed" }, "player-overlay-seed");
  const one = grid.setUserProgressCells(base, "gm-1", "iron", [1, 2], "open").map;
  const two = grid.setUserProgressCells(one, "player-1", "iron", [1, 2], "open").map;
  const three = grid.setUserProgressCells(two, "player-2", "iron", [2, 3], "open").map;
  const counts = plain(grid.buildPlayersProgressOverlay(three, "iron", [
    { id: "gm-1", isGM: true },
    { id: "player-1", isGM: false },
    { id: "player-2", isGM: false }
  ]));
  assert.deepEqual(counts, { "1,0": 1, "2,0": 2, "3,0": 1 });
  assert.equal(Object.keys(counts).length, 3);
});

test("overlay refresh runs when another player's profile changes while GM views a different profile", () => {
  const runtime = createRuntimeHarness();
  const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
  const base = grid.normalizePrivateMap({ seed: "gm-overlay-refresh" }, "gm-overlay-refresh");
  App.gmViewUserId = "gm-1";
  App.sharedState = grid.buildUserProgressView(base, "gm-1");
  let overlayRefreshes = 0;
  const app = Object.create(App.prototype);
  app._showPlayersOverlay = true;
  app._refreshPlayerProgressOverlay = () => { overlayRefreshes++; };
  app._draw = () => {};
  app.element = { querySelector: selector => selector === "#forge-grid-canvas" ? {} : null };
  runtime.ui.windows.forge = app;

  const playerMap = grid.setUserProgressCells(base, "player-1", "iron", [88], "open").map;
  const playerView = grid.buildUserProgressView(playerMap, "player-1");
  const redrawCount = App.updateSharedState(playerView);
  assert.equal(redrawCount, 0);
  assert.equal(overlayRefreshes, 1);
  assert.equal(App.sharedState.userId, "gm-1");
});

test("diagnostics serialization redacts seeds, tokens, private progress and nested secrets", () => {
  const sanitized = plain(diagnostics.serializeDiagnosticValue({
    seed: "sensitive-seed",
    token: "secret-token",
    progressByUser: { player: { iron: [1, 2] } },
    nested: { password: "pass", visible: "safe" },
    visible: "kept"
  }));
  assert.equal(sanitized.seed, "[REDACTED]");
  assert.equal(sanitized.token, "[REDACTED]");
  assert.equal(sanitized.progressByUser, "[REDACTED]");
  assert.equal(sanitized.nested.password, "[REDACTED]");
  assert.equal(sanitized.nested.visible, "safe");
  assert.equal(sanitized.visible, "kept");
  assert.match(diagnostics.redactDiagnosticString("seed=abc123"), /seed=\[REDACTED\]/);
});

test("generator commits current settings even when its visual preview signature is stale", () => {
  assert.match(source, /const previewWasCurrent = signature === this\._generationPreviewSignature/);
  assert.doesNotMatch(source, /Предпросмотр обновлён\. Проверь рисунок и нажми генерацию ещё раз/);
  assert.match(source, /grid_generation_started/);
  assert.match(source, /grid_generation_completed/);
});

test("one-click diagnostic download is wired for player and GM application renders", () => {
  assert.match(template, /id="forge-diagnostics-export-btn"/);
  assert.match(source, /diagnosticsExportButton\.onclick = \(\) => downloadDiagnosticsBundle\(this\)/);
  assert.match(source, /window\.addEventListener\("unhandledrejection"/);
  assert.match(source, /window\.addEventListener\("error"/);
  assert.match(source, /console\.warn|console\[level\]/);
});



test("GM reveal targets the viewed profile or all profiles only when explicitly selected", async () => {
  const runtime = createRuntimeHarness();
  runtime.addUser({ id: "gm-2", active: false, isGM: true, isBanned: false });
  runtime.addUser({ id: "player-2", active: false, isGM: false, isBanned: false });
  await runtime.start();
  const reveal = runtime.sandbox.CONFIG.queries["fantasy-forge.revealCell"];
  const gm = runtime.game.users.get("gm-1");

  await reveal({
    x: 4, y: 5, material: "iron", scope: "selected", targetUserId: "player-1"
  }, {}, gm);
  let map = runtime.game.settings.get("fantasy-forge", "gmPrivateGridData");
  assert.deepEqual(plain(map.progressByUser["player-1"].iron), [504]);
  assert.equal(map.progressByUser["gm-1"], undefined);
  assert.equal(map.progressByUser["gm-2"], undefined);
  assert.equal(map.progressByUser["player-2"], undefined);

  await reveal({
    x: 7, y: 8, material: "iron", scope: "all", targetUserId: "player-1"
  }, {}, gm);
  map = runtime.game.settings.get("fantasy-forge", "gmPrivateGridData");
  for (const id of ["gm-1", "gm-2", "player-1", "player-2"]) {
    assert.deepEqual(plain(map.progressByUser[id].iron), id === "player-1"
      ? [504, 807] : [807]);
  }
});



test("non-active GM clicks honor the world-wide GM open scope setting", async () => {
  const runtime = createRuntimeHarness();
  const secondGM = { id: "gm-2", active: true, isGM: true, isBanned: false };
  runtime.addUser(secondGM);
  await runtime.start();
  await runtime.game.settings.set("fantasy-forge", "gmOpenScope", "all");
  const reveal = runtime.sandbox.CONFIG.queries["fantasy-forge.revealCell"];

  // Sender is a GM, but the currently active request handler belongs to gm-1.
  await reveal({ x: 9, y: 6, material: "steel" }, {}, secondGM);
  const map = runtime.game.settings.get("fantasy-forge", "gmPrivateGridData");
  for (const id of ["gm-1", "gm-2", "player-1"]) {
    assert.deepEqual(plain(map.progressByUser[id].steel), [609]);
  }
});



test("visible version badge is populated from the installed module manifest version", () => {
  assert.match(template, /id="forge-module-version"[^>]*>v\{\{moduleVersion\}\}<\/span>/);
  assert.match(source, /moduleVersion: game\.modules\?\.get\?\.\(MODULE_ID\)\?\.version/);
  assert.match(source, /moduleVersion:/);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});


test("copying one material replaces only that grid and preserves the target's other materials", () => {
  const base = grid.normalizePrivateMap({ seed: "single-grid-copy" }, "single-grid-copy");
  const sourceIron = grid.setUserProgressCells(base, "source", "iron", [10, 20], "open").map;
  const sourceSteel = grid.setUserProgressCells(sourceIron, "source", "steel", [30], "open").map;
  const targetIron = grid.setUserProgressCells(sourceSteel, "target", "iron", [99], "open").map;
  const targetSilver = grid.setUserProgressCells(targetIron, "target", "silver", [77], "open").map;

  const copied = grid.copyUserProgress(targetSilver, "source", "target", "iron");
  assert.equal(copied.changed, true);
  assert.deepEqual(plain(copied.map.progressByUser.target), {
    iron: [10, 20],
    silver: [77]
  });
  assert.deepEqual(plain(copied.map.progressByUser.source), {
    iron: [10, 20],
    steel: [30]
  });
  assert.deepEqual(plain(copied.copiedMaterials), ["iron"]);
});

test("copying a material with no source discoveries clears only that target grid", () => {
  const base = grid.normalizePrivateMap({ seed: "empty-grid-copy" }, "empty-grid-copy");
  const targetIron = grid.setUserProgressCells(base, "target", "iron", [1, 2], "open").map;
  const targetSteel = grid.setUserProgressCells(targetIron, "target", "steel", [3], "open").map;
  const sourceSilver = grid.setUserProgressCells(targetSteel, "source", "silver", [4], "open").map;

  const copied = grid.copyUserProgress(sourceSilver, "source", "target", "iron");
  assert.equal(copied.changed, true);
  assert.deepEqual(plain(copied.map.progressByUser.target), { steel: [3] });
});

test("copying all materials still replaces the complete target profile", () => {
  const base = grid.normalizePrivateMap({ seed: "all-grid-copy" }, "all-grid-copy");
  const sourceIron = grid.setUserProgressCells(base, "source", "iron", [1], "open").map;
  const sourceSteel = grid.setUserProgressCells(sourceIron, "source", "steel", [2], "open").map;
  const targetSilver = grid.setUserProgressCells(sourceSteel, "target", "silver", [99], "open").map;
  const copied = grid.copyUserProgress(targetSilver, "source", "target", null);

  assert.deepEqual(plain(copied.map.progressByUser.target), { iron: [1], steel: [2] });
  assert.deepEqual(plain(copied.copiedMaterials), ["iron", "steel", "silver", "mithril"]);
}); 

test("additive transfer unions one material and preserves the recipient's other discoveries", () => {
  const base = grid.normalizePrivateMap({ seed: "learning-one-material" }, "learning-one-material");
  const sourceIron = grid.setUserProgressCells(base, "source", "iron", [1, 4, 8], "open").map;
  const sourceSteel = grid.setUserProgressCells(sourceIron, "source", "steel", [12], "open").map;
  const targetIron = grid.setUserProgressCells(sourceSteel, "target", "iron", [4, 9], "open").map;
  const targetSteel = grid.setUserProgressCells(targetIron, "target", "steel", [15], "open").map;
  const copied = grid.copyUserProgress(targetSteel, "source", "target", "iron", "add");

  assert.equal(copied.changed, true);
  assert.equal(copied.mode, "add");
  assert.equal(copied.addedCells, 2);
  assert.deepEqual(plain(copied.map.progressByUser.target), { iron: [1, 4, 8, 9], steel: [15] });
  assert.deepEqual(plain(copied.map.progressByUser.source), { iron: [1, 4, 8], steel: [12] });
});

test("additive transfer across all materials keeps recipient-only grids and adds source discoveries", () => {
  const base = grid.normalizePrivateMap({ seed: "learning-all-materials" }, "learning-all-materials");
  const sourceIron = grid.setUserProgressCells(base, "source", "iron", [1, 2], "open").map;
  const sourceSteel = grid.setUserProgressCells(sourceIron, "source", "steel", [3], "open").map;
  const targetIron = grid.setUserProgressCells(sourceSteel, "target", "iron", [2, 4], "open").map;
  const targetSilver = grid.setUserProgressCells(targetIron, "target", "silver", [8], "open").map;
  const targetMithril = grid.setUserProgressCells(targetSilver, "target", "mithril", [9], "open").map;
  const copied = grid.copyUserProgress(targetMithril, "source", "target", null, "add");

  assert.equal(copied.addedCells, 2);
  assert.deepEqual(plain(copied.map.progressByUser.target), {
    iron: [1, 2, 4], steel: [3], silver: [8], mithril: [9]
  });
});

test("repeating additive transfer is idempotent and an empty source never removes target progress", () => {
  const base = grid.normalizePrivateMap({ seed: "learning-idempotent" }, "learning-idempotent");
  const source = grid.setUserProgressCells(base, "source", "steel", [10, 11], "open").map;
  const target = grid.setUserProgressCells(source, "target", "iron", [1], "open").map;
  const first = grid.copyUserProgress(target, "source", "target", null, "add");
  const revision = first.map.progressRevision;
  const repeated = grid.copyUserProgress(first.map, "source", "target", null, "add");
  const emptySource = grid.copyUserProgress(repeated.map, "empty-source", "target", "iron", "add");

  assert.equal(first.addedCells, 2);
  assert.equal(repeated.changed, false);
  assert.equal(repeated.addedCells, 0);
  assert.equal(repeated.map.progressRevision, revision);
  assert.equal(emptySource.changed, false);
  assert.deepEqual(plain(emptySource.map.progressByUser.target), { iron: [1], steel: [10, 11] });
});

test("player overlay hover details identify exact players for each cell", () => {
  const base = grid.normalizePrivateMap({ seed: "player-overlay-details" }, "player-overlay-details");
  const one = grid.setUserProgressCells(base, "player-1", "iron", [101, 202], "open").map;
  const two = grid.setUserProgressCells(one, "player-2", "iron", [101, 303], "open").map;
  const three = grid.setUserProgressCells(two, "gm-1", "iron", [101], "open").map;
  const details = plain(grid.buildPlayersProgressDetails(three, "iron", [
    { id: "gm-1", name: "Game Master", isGM: true },
    { id: "player-1", name: "Алиса", isGM: false },
    { id: "player-2", name: "Борис", isGM: false }
  ]));
  assert.deepEqual(details, {
    "1,1": ["Алиса", "Борис"],
    "2,2": ["Алиса"],
    "3,3": ["Борис"]
  });
  assert.equal(JSON.stringify(details).includes("Game Master"), false);
});

test("material selector redraws immediately without referencing GM-editor local variables", () => {
  const start = source.indexOf("materialSelect.onchange = () => {");
  assert.notEqual(start, -1);
  const end = source.indexOf("\n      };", start);
  assert.notEqual(end, -1);
  const handler = source.slice(start, end);
  assert.doesNotMatch(handler, /\bprogressCopyMaterial\b/);
  assert.match(handler, /querySelector\("#forge-progress-copy-material"\)/);
  assert.match(handler, /this\._draw\(canvas\)/);
  assert.match(handler, /material_selection_redrawn/);
});

test("GM progress actions use the currently viewed profile without switching to GM", () => {
  assert.doesNotMatch(source, /_activateGMProgressView/);
  assert.match(source, /targetUserId = normalizeUserId\(this\._viewUserId\) \|\| game\.user\.id/);
  assert.match(source, /payload\.targetUserId = normalizeUserId\(this\._viewUserId\)/);
  assert.match(source, /saveUserProgressCells\(stroke\.targetUserId, stroke\.materialId/);
  assert.match(source, /scope: this\._gmProgressScope === "all" \? "all" : "selected"/);
  assert.match(source, /scope === "all"\s*\?\s*getProgressScopeUserIds\("all"\)\s*:\s*\[target\.id\]/);
});

test("GM scope selector preserves the viewed profile and defaults to selected profile", () => {
  assert.match(source, /GM_OPEN_SCOPE_KEY, \{[\s\S]*?default: "selected"/);
  assert.match(source, /this\._gmProgressScope = game\.settings\.get\(MODULE_ID, GM_OPEN_SCOPE_KEY\) === "all" \? "all" : "selected"/);
  assert.doesNotMatch(source, /Show the active GM's own profile after changing the operation scope/);
  assert.match(template, /<option value="selected">Выбранный профиль<\/option>/);
  assert.match(template, /<option value="all">Все профили<\/option>/);
});

test("copy UI selects any profile and one material or all materials", () => {
  assert.match(template, /id="forge-progress-copy-from"[\s\S]*?progressUsers/);
  assert.match(template, /id="forge-progress-copy-to"[\s\S]*?progressUsers/);
  assert.match(template, /id="forge-progress-copy-material"/);
  assert.match(template, /<option value="all">Все материалы<\/option>/);
  assert.match(source, /copyUserProgressAndSave\(sourceId, targetId, materialId, mode\)/);
  assert.match(template, /id="forge-progress-copy-mode"/);
  assert.match(template, /<option value="add">Добавить прогресс \(обучение\)<\/option>/);
  assert.match(template, /<option value="replace">Заменить прогресс<\/option>/);
});

test("GM diagnostics query is restricted to GM requesters", async () => {
  const runtime = createRuntimeHarness();
  await runtime.start();
  const collect = runtime.sandbox.CONFIG.queries["fantasy-forge.collectClientDiagnostics"];
  await assert.rejects(collect({}, {}, runtime.game.users.get("player-1")), /только GM/i);
  const local = await collect({}, {}, runtime.game.users.get("gm-1"));
  assert.equal(local.format, "fantasy-forge-diagnostics");
  assert.equal(local.user.id, "gm-1");
});

test("one GM diagnostics export collects active clients and marks offline profiles", async () => {
  const runtime = createRuntimeHarness();
  const remoteBundle = {
    format: "fantasy-forge-diagnostics",
    schemaVersion: 1,
    exportedAt: "2026-12-27T00:00:00.000Z",
    user: { id: "player-1", name: "Player 1", isGM: false },
    entries: [{ timestamp: "2026-12-27T00:00:00.000Z", level: "ERROR", source: "console.error", message: "remote error" }]
  };
  const player = runtime.game.users.get("player-1");
  player.name = "Player 1";
  let queryArgs = null;
  player.query = async (...args) => {
    queryArgs = args;
    return remoteBundle;
  };
  runtime.addUser({ id: "player-2", name: "Offline Player", active: false, isGM: false, isBanned: false });
  await runtime.start();

  const world = await runtime.sandbox.window.FantasyForge.diagnostics.collectWorldDiagnosticsBundle();
  assert.equal(world.format, "fantasy-forge-world-diagnostics");
  assert.equal(world.summary.collectedClients, 2);
  assert.equal(world.summary.offlineClients, 1);
  assert.equal(world.summary.unavailableClients, 0);
  assert.equal(world.clients.find(client => client.userId === "player-1").status, "collected");
  assert.equal(world.clients.find(client => client.userId === "player-2").status, "offline");
  assert.equal(queryArgs[0], "fantasy-forge.collectClientDiagnostics");
  assert.equal(queryArgs[2].timeout, 8000);

  const downloaded = await runtime.sandbox.window.FantasyForge.diagnostics.downloadDiagnosticsBundle();
  assert.equal(downloaded, true);
  assert.equal(runtime.savedFiles.length, 1);
  assert.equal(runtime.savedFiles[0].type, "application/json");
  const saved = JSON.parse(runtime.savedFiles[0].data);
  assert.equal(saved.format, "fantasy-forge-world-diagnostics");
  assert.equal(saved.clients.length, 3);
});

test("diagnostics export uses Foundry's native file saver and composes console wrappers safely", () => {
  assert.match(source, /foundry\?\.utils\?\.saveDataToFile/);
  assert.match(source, /saveDiagnosticsPayload/);
  assert.match(source, /diagnosticsExportInProgress/);
  assert.match(source, /QUERY_DIAGNOSTICS/);
  assert.match(source, /grid_sync_request_started/);
  assert.match(source, /grid_sync_request_completed/);
  assert.match(source, /grid_invalidation_received/);
  assert.match(source, /reveal_request_failed/);
  assert.match(source, /DIAGNOSTICS_CONSOLE_WRAPPER/);
  assert.match(source, /Reflect\.apply\(original, this, args\)/);
  assert.match(source, /findOpenForgeApp/);
  assert.match(template, /Скачать логи клиентов/);
});

test("diagnostics bundle captures the currently open client's material, canvas and sync metadata", () => {
  const runtime = createRuntimeHarness();
  const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
  App.sharedState = grid.sanitizePublicState({
    revision: 42, userId: "player-1",
    openedByMaterial: {
      iron: { "1,2": { x: 1, y: 2, color: "#ffffff", result: "Found", itemType: "sword" } },
      steel: { "3,4": { x: 3, y: 4, color: "#ffffff", result: "Found", itemType: "sword" } }
    }
  });
  const canvas = {
    isConnected: true, width: 1200, height: 900, clientWidth: 600, clientHeight: 450,
    getBoundingClientRect: () => ({ width: 600, height: 450 })
  };
  const app = {
    _material: "steel",
    _viewUserId: "player-1",
    _opened: () => ({ "3,4": {} }),
    element: { querySelector: selector => selector === "#forge-grid-canvas" ? canvas : null }
  };
  runtime.ui.windows.forge = app;
  const bundle = runtime.sandbox.window.FantasyForge.diagnostics.buildDiagnosticsBundle();
  assert.equal(bundle.schemaVersion, 4);
  assert.equal(bundle.forge.materialId, "steel");
  assert.equal(bundle.forge.viewedUserId, "player-1");
  assert.equal(bundle.runtime.appOpen, true);
  assert.equal(bundle.runtime.publicStateRevision, 42);
  assert.equal(bundle.runtime.openedCellsInCurrentView, 1);
  assert.equal(bundle.runtime.openedCellsByMaterial.iron, 1);
  assert.equal(bundle.runtime.openedCellsByMaterial.steel, 1);
  assert.equal(bundle.runtime.canvas.clientWidth, 600);
  assert.equal(typeof bundle.runtime.sync.socketBound, "boolean");
});

test("diagnostics log export is bounded by entry count and serialized character budget", () => {
  for (let index = 0; index < 24; index++) {
    diagnostics.recordForgeDiagnostic("large_log_test", { detail: "x".repeat(1800), index });
  }
  const compact = diagnostics.getDiagnosticEntriesForExport(24, 12000);
  assert.ok(compact.length > 0);
  assert.ok(JSON.stringify(compact).length < 12200);
});



test("v0.3 workspace uses Foundry-native tabs while keeping one persistent scene canvas outside every tab", () => {
  const tabsAt = source.indexOf("static TABS = {");
  assert.notEqual(tabsAt, -1);
  assert.match(source, /workspace:\s*\{\s*tabs:\s*\[/);
  assert.match(source, /initial: "grid"/);
  assert.match(source, /super\._prepareContext\(options\)/);
  assert.match(template, /<nav class="tabs ff-tab-nav" data-group="workspace"/);
  assert.match(template, /<canvas id="forge-grid-canvas"/);
  assert.match(template, /<section class="tab[^>]*data-tab="grid"/);
  const sceneIndex = template.indexOf('<div class="forge-grid-canvas-wrap ff-grid-viewport">');
  const sidebarIndex = template.indexOf('<aside class="ff-sidebar"');
  assert.ok(sceneIndex > 0 && sidebarIndex > sceneIndex);
  for (const tab of ["design","players","tools","rules","progress"]) {
    assert.match(template, new RegExp('data-tab="' + tab + '"'));
  }
  assert.match(source, /this\.constructor\.viewState\.set\(this, normalizeCameraState\(savedCamera\)\)/);
  assert.doesNotMatch(source, /viewState\.set\([^,]+,\s*\{\s*zoom:\s*1,\s*ox:\s*0,\s*oy:\s*0\s*\}\)/);
});

test("workspace tab clicks use the explicit panel map without invoking the unsupported native tab resolver", () => {
  const runtime = createRuntimeHarness();
  const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
  const app = Object.create(App.prototype);
  const makeClassList = () => {
    const values = new Set();
    return {
      add(value) { values.add(value); },
      remove(value) { values.delete(value); },
      contains(value) { return values.has(value); },
      toggle(value, force) {
        const next = force === undefined ? !values.has(value) : Boolean(force);
        if (next) values.add(value);
        else values.delete(value);
        return next;
      }
    };
  };
  const makePanel = tab => ({
    dataset: { group: "workspace", tab },
    classList: makeClassList(),
    attributes: {},
    hidden: false,
    setAttribute(name, value) { this.attributes[name] = String(value); }
  });
  const panels = [makePanel("grid"), makePanel("tools")];
  const makeNavItem = tab => ({
    dataset: { tab, ffFeedback: "tab" },
    classList: makeClassList(),
    attributes: {},
    hidden: false,
    matches(selector) { return selector.includes(".ff-tab-nav .item"); },
    closest(selector) {
      if (selector === ".ff-tab-nav .item[data-tab]" || selector === ".ff-tab-nav .item") return this;
      if (selector === ".ff-tab-nav") return nav;
      return null;
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; }
  });
  const gridItem = makeNavItem("grid");
  const toolsItem = makeNavItem("tools");
  const navItems = [gridItem, toolsItem];
  const nav = {
    dataset: { group: "workspace" },
    setAttribute(name, value) { this[name] = String(value); },
    querySelectorAll() { return navItems; }
  };
  let clickHandler = null;
  const root = {
    contains(target) { return navItems.includes(target); },
    querySelector(selector) { return selector.includes(".ff-tab-nav") ? nav : null; },
    querySelectorAll(selector) { return selector.includes(".ff-tab-panel") ? panels : []; },
    addEventListener(type, handler, capture) {
      assert.equal(type, "click");
      assert.equal(capture, true);
      clickHandler = handler;
    },
    removeEventListener() {}
  };
  app.element = { querySelector: selector => selector === ".forge-grid-shell" ? root : null };
  app.tabGroups = { workspace: "grid" };
  const changeCalls = [];
  app.changeTab = (tab, group, options) => changeCalls.push({ tab, group, options });

  app._bindWorkspaceFeedback();
  assert.equal(panels[0].hidden, false);
  assert.equal(panels[1].hidden, true);

  let prevented = false;
  let propagationStopped = false;
  const event = {
    target: toolsItem,
    preventDefault() { prevented = true; },
    stopImmediatePropagation() { propagationStopped = true; }
  };
  clickHandler(event);

  assert.equal(changeCalls.length, 0);
  assert.equal(prevented, true);
  assert.equal(propagationStopped, true);
  assert.equal(app.tabGroups.workspace, "tools");
  assert.equal(panels[0].hidden, true);
  assert.equal(panels[1].hidden, false);
  assert.equal(panels[0].classList.contains("active"), false);
  assert.equal(panels[1].classList.contains("active"), true);
  assert.equal(gridItem.attributes["aria-selected"], "false");
  assert.equal(toolsItem.attributes["aria-selected"], "true");
});

test("workspace navigation hides tabs without a rendered panel for the current role", () => {
  const runtime = createRuntimeHarness();
  const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
  const app = Object.create(App.prototype);
  const item = {
    dataset: { tab: "design" },
    classList: { toggle() {} },
    setAttribute(name, value) { this[name] = String(value); }
  };
  const nav = { dataset: { group: "workspace" }, querySelectorAll: () => [item], setAttribute() {} };
  const panel = { dataset: { group: "workspace", tab: "grid" }, classList: { toggle() {} }, setAttribute() {}, hidden: false };
  const root = {
    querySelectorAll: () => [panel],
    querySelector: () => nav
  };
  app.element = { querySelector: () => root };
  app.tabGroups = { workspace: "grid" };
  app._applyWorkspaceTabPresentation("grid", "workspace", nav);
  assert.equal(item.hidden, true);
  assert.equal(item["aria-disabled"], "true");
});

test("GM workspace keeps existing controls in task-based sections and conditionally hides GM editor from players", () => {
  for (const id of [
    "forge-gm-view-user","forge-gm-open-scope","forge-gm-player-overlay-btn",
    "forge-seed-input","forge-seed-random","forge-generate-btn",
    "forge-pattern-profile","forge-patch-scale","forge-edge-roughness",
    "forge-edge-detail","forge-detail-scale","forge-stretch","forge-color-count",
    "forge-palette-swatches","forge-brush-mode-btn","forge-progress-brush-mode-btn",
    "forge-progress-brush-action","forge-progress-copy-from","forge-progress-copy-to",
    "forge-progress-copy-material","forge-progress-copy-mode","forge-progress-copy-btn",
    "forge-pattern-library-list","forge-pattern-save","forge-pattern-apply",
    "forge-pattern-delete","forge-diagnostics-export-btn"
  ]) assert.match(template, new RegExp('id="' + id + '"'));
  assert.match(template, /\{\{#if isActiveGM\}\}[\s\S]*?id="forge-gm-editor"/);
  assert.match(template, /\{\{#if isActiveGM\}\}[\s\S]*?data-tab="players"/);
  assert.match(template, /\{\{else\}\}[\s\S]*?data-tab="progress"/);
  assert.match(template, /{{#each materialProgress}}/);
});

test("interface theme is client-local and offers four isolated themes", () => {
  assert.match(source, /UI_THEMES = \["forge", "basalt", "ember", "moonstone"\]/);
  assert.match(source, /UI_THEME_KEY,\s*\{\s*name: "Цветовая тема Fantasy Forge", scope: "client"/);
  for (const id of ["forge","basalt","ember","moonstone"]) {
    assert.match(template, new RegExp('<option value="' + id + '">'));
    if (id !== "forge") assert.match(css, new RegExp('data-ff-theme="' + id + '"'));
  }
  const legacyCss = css.slice(0, css.indexOf("/* v0.3.0 — layered workspace shell"));
  assert.doesNotMatch(legacyCss, /^\s*[.#]forge-/m);
  assert.match(source, /ui_theme_changed/);
});

test("layered scene exposes image, material mask, effects and overlay planes with aligned camera transforms", () => {
  for (const name of ["image","material-mask","effects","overlays"]) {
    assert.match(template, new RegExp('data-ff-layer="' + name + '"'));
  }
  assert.match(template, /id="ff-grid-image"/);
  assert.match(template, /id="ff-effects-canvas"/);
  assert.match(source, /fantasyForge\.sceneLayersReady/);
  assert.match(source, /fantasyForge\.sceneCameraUpdated/);
  assert.match(source, /applyBoardGeometry\(image\)/);
  assert.match(source, /applyBoardGeometry\(overlay\)/);
  assert.match(source, /imageRevealMode/);
  assert.match(source, /context\.clearRect\(left, top/);
  assert.match(source, /context\.fillRect\(left, top/);
});

test("button feedback is namespaced and does not install global document listeners", () => {
  assert.match(source, /fantasyForge\.uiFeedback/);
  assert.match(source, /Hooks\.callAll\("fantasyForge\.uiFeedback"/);
  assert.match(source, /_bindWorkspaceFeedback\(\)/);
  assert.match(source, /root\.addEventListener\("click", this\._ffFeedbackHandler, true\)/);
  assert.doesNotMatch(source, /document\.addEventListener\(["']click/);
});

test("camera normalization clamps persisted values and is shared by all workspace tabs", () => {
  const normalized = plain(sandbox.window.FantasyForge.ui.normalizeCameraState({
    zoom: 99, ox: 15000, oy: -50000
  }));
  assert.deepEqual(normalized, { zoom: 24, ox: 12000, oy: -12000 });
  assert.match(source, /UI_CAMERA_KEY,\s*\{\s*name: "Положение камеры Fantasy Forge", scope: "client"/);
  assert.match(source, /this\._persistCamera\(\)/);
  assert.match(source, /activeWorkspaceTab/);
});

test("pan uses captured Pointer Events, animation-frame redraw and prevents accidental cell reveal", async () => {
  const runtime = createRuntimeHarness();
  const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
  const app = Object.create(App.prototype);
  const calls = { captures: [], releases: [], draws: 0, persisted: 0 };
  const classes = new Set();
  const canvas = {
    clientWidth: 500, clientHeight: 500,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 500, height: 500 }),
    setPointerCapture: id => calls.captures.push(id),
    hasPointerCapture: id => calls.captures.includes(id),
    releasePointerCapture: id => calls.releases.push(id),
    classList: { add: x => classes.add(x), remove: x => classes.delete(x) },
    contains: () => true
  };
  app.element = { querySelector: selector => selector === "#forge-grid-canvas" ? canvas : null };
  app._material = "iron";
  app._draw = () => { calls.draws++; };
  app._persistCamera = () => { calls.persisted++; };
  app._updateLabels = () => {};
  App.viewState.set(app, { zoom: 1, ox: 0, oy: 0 });
  app._bindCanvasPointer(canvas);
  canvas.onpointerdown({ button: 0, pointerId: 7, isPrimary: true, clientX: 100, clientY: 120, preventDefault() {} });
  assert.deepEqual(calls.captures, [7]);
  assert.equal(classes.has("ff-is-dragging"), true);
  canvas.onpointermove({ pointerId: 7, clientX: 145, clientY: 150 });
  await new Promise(resolve => setTimeout(resolve, 25));
  const view = App.viewState.get(app);
  assert.equal(view.pan, true);
  assert.equal(view.ox, 45);
  assert.equal(view.oy, 30);
  canvas.onpointerup({ type: "pointerup", pointerId: 7 });
  assert.equal(calls.persisted, 1);
  assert.equal(classes.has("ff-is-dragging"), false);
  assert.equal(calls.releases.includes(7), true);
  canvas.onclick({});
  assert.equal(Boolean(app._suppressNextCanvasClick), false);
});

test("cancelled pointer gesture cannot suppress the next intentional cell click", () => {
  const runtime = createRuntimeHarness();
  const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
  const app = Object.create(App.prototype);
  const canvas = {
    clientWidth: 400, clientHeight: 400,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
    setPointerCapture() {}, hasPointerCapture: () => false, releasePointerCapture() {},
    classList: { add() {}, remove() {} }, contains: () => true
  };
  app.element = { querySelector: () => canvas };
  app._material = "iron";
  app._draw = () => {};
  app._persistCamera = () => {};
  app._updateLabels = () => {};
  App.viewState.set(app, { zoom: 1, ox: 0, oy: 0 });
  app._bindCanvasPointer(canvas);
  canvas.onpointerdown({ button: 0, pointerId: 1, isPrimary: true, clientX: 50, clientY: 50, preventDefault() {} });
  canvas.onpointermove({ pointerId: 1, clientX: 100, clientY: 100 });
  canvas.onpointercancel({ type: "pointercancel", pointerId: 1 });
  assert.equal(App.viewState.get(app).pan, false);
  assert.equal(Boolean(app._suppressNextCanvasClick), false);
});

test("all legacy GM operations remain wired after the interface reorganization", () => {
  for (const marker of [
    "generate.onclick = async () =>", "librarySaveButton.onclick = async () =>",
    "libraryApplyButton.onclick = async () =>", "libraryDeleteButton.onclick = async () =>",
    "progressCopyButton.onclick = async () =>", "brushModeButton.onclick = async () =>",
    "progressBrushButton.onclick = () =>", "materialSelect.onchange = () =>",
    "viewUserSelect.onchange = async () =>", "playerOverlayButton.onclick = () =>"
  ]) assert.ok(source.includes(marker), "Missing legacy operation binding: " + marker);
  assert.match(template, /id="forge-gm-editor" class="ff-editor-root"/);
  assert.match(source, /this\._bindEditor\(\)/);
});


test("tool patterns normalize safely, remain unique and always contain the impact origin", () => {
  const pattern = plain(grid.normalizeToolPattern([
    [0, 0], [1, 0], [1, 0], [99, 2], ["2", 1], [-4, 3], [0, 0]
  ]));
  assert.deepEqual(pattern, [[0, 0], [1, 0], [2, 1], [-4, 3]]);
  const tools = plain(grid.normalizeForgeTools([
    { id: "custom-1", name: "Клиновидное зубило", pattern: [[-1, 0], [0, 0], [1, 0]] },
    { id: "custom-1", name: "Дубликат", pattern: [[0, 0]] },
    { id: "bad", name: "", pattern: [[0, 0]] }
  ]));
  assert.equal(tools[0].id, "standard-hammer");
  assert.equal(tools.length, 2);
  assert.equal(tools[1].name, "Клиновидное зубило");
  assert.equal(tools[1].pattern.length, 3);
});

test("repeat-click filtering checks every cell in the player's tool footprint, not only its center", () => {
  const publicState = grid.sanitizePublicState({
    openedByMaterial: {
      iron: { "10,11": { x: 10, y: 11, color: "#ffffff", result: "Found", itemType: "sword" } }
    }
  });
  const footprint = [11 * 100 + 10, 11 * 100 + 9];
  assert.equal(grid.shouldIgnoreRevealClick({
    isActiveGM: false, privateGridVisible: false, brushMode: false,
    publicState, materialId: "iron", x: 10, y: 11, indices: footprint
  }), false);
  const completed = grid.setUserProgressCells(
    grid.normalizePrivateMap({ seed: "repeat-footprint" }, "repeat-footprint"),
    "player-1", "iron", footprint, "open"
  ).map;
  const completeState = grid.buildUserProgressView(completed, "player-1");
  assert.equal(grid.shouldIgnoreRevealClick({
    isActiveGM: false, privateGridVisible: false, brushMode: false,
    publicState: completeState, materialId: "iron", x: 10, y: 11, indices: footprint
  }), true);
});

test("player reveal footprint uses the stored profile tool and mastery and clips at board edges", () => {
  const data = {
    tools: [{ id: "custom-cross", name: "Крестовое зубило", pattern: [[0,0],[-1,0],[1,0],[0,-1],[0,1]] }],
    profiles: { "player-1": { mastery: 5, toolId: "custom-cross" } }
  };
  const center = plain(grid.buildPlayerRevealIndices(data, "player-1", 10, 11));
  assert.equal(center.toolId, "custom-cross");
  assert.equal(center.toolName, "Крестовое зубило");
  assert.equal(center.mastery, 5);
  assert.ok(center.indices.length > 5);
  assert.ok(center.indices.includes(11 * 100 + 10));

  const corner = plain(grid.buildPlayerRevealIndices(data, "player-1", 0, 0));
  assert.ok(corner.indices.includes(0));
  assert.ok(corner.indices.every(index => index >= 0 && index < 10000));
  assert.equal(new Set(corner.indices).size, corner.indices.length);
});

test("authenticated player reveal applies server-side mastery and custom tool footprint, ignoring client tool claims", async () => {
  const runtime = createRuntimeHarness();
  await runtime.start();
  const data = {
    schemaVersion: 1,
    tools: [{ id: "custom-wide", name: "Широкое зубило", pattern: [[0,0],[-1,0],[1,0]] }],
    profiles: { "player-1": { mastery: 5, toolId: "custom-wide" } }
  };
  await runtime.game.settings.set("fantasy-forge", "craftingProfilesAndTools", data);
  const reveal = runtime.sandbox.CONFIG.queries["fantasy-forge.revealCell"];
  const expected = plain(grid.buildPlayerRevealIndices(data, "player-1", 10, 11));
  const state = await reveal({
    x: 10, y: 11, material: "iron",
    mastery: 10, toolId: "standard-hammer", scope: "all", targetUserId: "gm-1"
  }, { sender: { id: "player-1" } });
  const expectedKeys = expected.indices.map(index => (index % 100) + "," + Math.floor(index / 100)).sort();
  assert.deepEqual(Object.keys(state.openedByMaterial.iron).sort(), expectedKeys);
  const map = runtime.game.settings.get("fantasy-forge", "gmPrivateGridData");
  assert.deepEqual(map.progressByUser["player-1"].iron, expected.indices);
  assert.equal(map.progressByUser["gm-1"], undefined);
  assert.ok(expected.indices.length > 1);
});

test("crafting profiles sanitize mastery, assigned tools and persistent statistics", () => {
  const data = plain(grid.normalizeForgeCraftingData({
    schemaVersion: 999,
    tools: [{ id: "custom-axe", name: "Боевой молот", pattern: [[-1, 0], [0, 0], [1, 0]] }],
    profiles: {
      "player-1": {
        mastery: 99,
        toolId: "custom-axe",
        stats: {
          totalCrafts: 17, successes: 12, failures: 5,
          byMaterial: { iron: 10, unknown: 900 },
          byItem: { sword: 12, invalid: 50 },
          byQuality: { masterwork: 3, invalid: 9 },
          totalDurationMs: 125000,
          recentEvents: [{ id: "e1", materialId: "iron", itemType: "sword", outcome: "success" }]
        }
      },
      "player-2": { mastery: -4, toolId: "missing-tool" }
    }
  }));
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.profiles["player-1"].mastery, 10);
  assert.equal(data.profiles["player-1"].toolId, "custom-axe");
  assert.equal(data.profiles["player-1"].stats.totalCrafts, 17);
  assert.deepEqual(data.profiles["player-1"].stats.byMaterial, { iron: 10 });
  assert.equal(data.profiles["player-1"].stats.byItem.invalid, undefined);
  assert.equal(data.profiles["player-2"].mastery, 1);
  assert.equal(data.profiles["player-2"].toolId, "standard-hammer");
});

test("mastery expands the same configured tool shape without losing origin or symmetry", () => {
  const base = [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]];
  const novice = plain(grid.scaleForgeToolPattern(base, 1));
  const expert = plain(grid.scaleForgeToolPattern(base, 10));
  const noviceSet = new Set(novice.map(([x, y]) => x + "," + y));
  const expertSet = new Set(expert.map(([x, y]) => x + "," + y));
  assert.ok(noviceSet.has("0,0"));
  assert.ok(expertSet.has("0,0"));
  assert.ok(expertSet.size > noviceSet.size);
  for (const [x, y] of expert) {
    assert.ok(expertSet.has((-x) + "," + y), "horizontal symmetry at " + x + "," + y);
    assert.ok(expertSet.has(x + "," + (-y)), "vertical symmetry at " + x + "," + y);
  }
});

test("crafting event aggregation counts outcome, material, item, quality, duration and bounded history", () => {
  let data = plain(grid.normalizeForgeCraftingData(null));
  for (let index = 0; index < 35; index++) {
    const result = grid.buildForgeCraftingEvent(data, "player-1", {
      id: "craft-" + index,
      materialId: index % 2 ? "iron" : "steel",
      itemType: "sword",
      outcome: index % 3 ? "success" : "failure",
      quality: index % 3 ? "good" : "ordinary",
      durationMs: 1500,
      toolId: "standard-hammer"
    }, "2026-12-27T15:00:00.000Z");
    data = plain(result.data);
  }
  const profile = plain(grid.getForgeCraftingProfile(data, "player-1"));
  assert.equal(profile.stats.totalCrafts, 35);
  assert.equal(profile.stats.successes, 23);
  assert.equal(profile.stats.failures, 12);
  assert.equal(profile.stats.byMaterial.iron + profile.stats.byMaterial.steel, 35);
  assert.equal(profile.stats.byItem.sword, 35);
  assert.equal(profile.stats.byTool["standard-hammer"], 35);
  assert.equal(profile.stats.recentEvents[0].toolName, "Стандартный молот");
  assert.equal(profile.stats.totalDurationMs, 52500);
  assert.equal(profile.stats.recentEvents.length, 30);
  assert.equal(profile.stats.recentEvents[0].id, "craft-5");
  assert.equal(profile.stats.recentEvents[29].id, "craft-34");
  assert.throws(() => grid.buildForgeCraftingEvent(data, "player-1", {
    materialId: "unknown", itemType: "sword", outcome: "success"
  }), /корректные материал и изделие/);
});

test("craft event IDs are idempotent and invalid outcomes are rejected", () => {
  const first = grid.buildForgeCraftingEvent(null, "player-1", {
    id: "stable-event-1", materialId: "iron", itemType: "sword", outcome: "success"
  }, "2026-12-27T15:00:00.000Z");
  const duplicate = grid.buildForgeCraftingEvent(first.data, "player-1", {
    id: "stable-event-1", materialId: "iron", itemType: "sword", outcome: "success"
  }, "2026-12-27T15:01:00.000Z");
  assert.equal(first.duplicate, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.data.profiles["player-1"].stats.totalCrafts, 1);
  assert.throws(() => grid.buildForgeCraftingEvent(first.data, "player-1", {
    id: "stable-event-2", materialId: "iron", itemType: "sword", outcome: "maybe"
  }), /success или failure/);
});

test("craft event query trusts Foundry sender identity and persists a player's aggregate in world settings", async () => {
  const runtime = createRuntimeHarness();
  await runtime.start();
  const handler = runtime.sandbox.CONFIG.queries["fantasy-forge.recordCraftingEvent"];
  await assert.rejects(
    handler({ materialId: "steel", itemType: "sword", outcome: "success" }, {}),
    /Не удалось подтвердить активного пользователя/
  );
  const profile = await handler(
    { materialId: "steel", itemType: "sword", outcome: "success", quality: "excellent", durationMs: 4200 },
    { sender: { id: "player-1" } }
  );
  assert.equal(profile.stats.totalCrafts, 1);
  assert.equal(profile.stats.successes, 1);
  assert.equal(profile.stats.byMaterial.steel, 1);
  assert.equal(profile.stats.byItem.sword, 1);
  assert.equal(profile.stats.byQuality.excellent, 1);
  const stored = runtime.game.settings.get("fantasy-forge", "craftingProfilesAndTools");
  assert.equal(stored.profiles["player-1"].stats.totalCrafts, 1);
  assert.equal(stored.profiles["player-1"].stats.recentEvents[0].durationMs, 4200);
});

test("right-click drag pans the canvas while either GM brush is active and never closes a cell", async () => {
  for (const brush of ["color", "progress"]) {
    const runtime = createRuntimeHarness();
    await runtime.start();
    const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
    const app = Object.create(App.prototype);
    const calls = { captures: [], releases: [], persisted: 0 };
    const classes = new Set();
    const canvas = {
      clientWidth: 500, clientHeight: 500,
      isConnected: true,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 500, height: 500 }),
      setPointerCapture: id => calls.captures.push(id),
      hasPointerCapture: id => calls.captures.includes(id),
      releasePointerCapture: id => calls.releases.push(id),
      classList: { add: x => classes.add(x), remove: x => classes.delete(x) },
      contains: () => true
    };
    app.element = { querySelector: selector => selector === "#forge-grid-canvas" ? canvas : null };
    app._material = "iron";
    app._edit = brush === "color";
    app._gmRevealAll = brush === "color";
    app._progressBrushEnabled = brush === "progress";
    app._draw = () => {};
    app._persistCamera = () => { calls.persisted++; };
    app._updateLabels = () => {};
    App.viewState.set(app, { zoom: 1, ox: 0, oy: 0 });
    app._bindCanvasPointer(canvas);

    let prevented = false;
    canvas.onpointerdown({
      button: 2, pointerId: 11, isPrimary: true, pointerType: "mouse",
      clientX: 100, clientY: 100, preventDefault() { prevented = true; }
    });
    assert.equal(prevented, true);
    assert.deepEqual(calls.captures, [11]);
    assert.equal(classes.has("ff-is-dragging"), true);

    canvas.onpointermove({ pointerId: 11, clientX: 146, clientY: 132 });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(App.viewState.get(app).ox, 46);
    assert.equal(App.viewState.get(app).oy, 32);

    canvas.onpointerup({ type: "pointerup", pointerId: 11 });
    assert.equal(calls.persisted, 1);
    assert.equal(classes.has("ff-is-dragging"), false);
    assert.equal(calls.releases.includes(11), true);

    let contextPrevented = false;
    await canvas.oncontextmenu({
      button: 2, clientX: 110, clientY: 120,
      preventDefault() { contextPrevented = true; }
    });
    assert.equal(contextPrevented, true);
    assert.equal(calls.persisted, 1);
  }
});

test("active brush controls publish pressed state and reflect the selected progress action", () => {
  const runtime = createRuntimeHarness();
  const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
  const makeButton = () => {
    const values = new Set();
    const attrs = {};
    return {
      textContent: "",
      attrs,
      classes: values,
      classList: { toggle(name, on) { if (on) values.add(name); else values.delete(name); } },
      setAttribute(name, value) { attrs[name] = String(value); }
    };
  };
  const color = makeButton(), progress = makeButton(), gridButton = makeButton();
  const app = Object.create(App.prototype);
  app._edit = true;
  app._progressBrushEnabled = false;
  app._gmRevealAll = true;
  app._progressBrushAction = "close";
  app.element = { querySelector: selector => {
    if (selector === "#forge-brush-mode-btn") return color;
    if (selector === "#forge-progress-brush-mode-btn") return progress;
    if (selector === "#forge-open-grid-btn") return gridButton;
    return null;
  } };
  app._syncBrushModeButtons();
  assert.equal(color.attrs["aria-pressed"], "true");
  assert.equal(color.classes.has("is-active"), true);
  assert.equal(progress.attrs["aria-pressed"], "false");
  assert.match(progress.textContent, /закрытия/);
  assert.equal(gridButton.attrs["aria-pressed"], "true");
});

test("constructor preview is hosted on the main scene canvas and tool/player profile controls are present", () => {
  assert.equal((template.match(/id="forge-generation-preview-canvas"/g) || []).length, 1);
  assert.match(template, /id="ff-scene-layers"[\s\S]*?id="forge-generation-preview-canvas"/);
  assert.match(template, /id="forge-preview-refresh"/);
  assert.match(template, /id="forge-preview-hide"/);
  assert.match(template, /id="forge-custom-tool-pattern"/);
  assert.match(template, /data-ff-open-profile/);
  assert.match(source, /new ForgePlayerProfileApp\(userId,\s*\{/);
  assert.match(source, /_syncGenerationPreview\(\)/);
  assert.match(source, /_generationPreviewTabActive/);
  assert.match(source, /renderCustomToolEditor\(toolSelect\.value, true\)/);
  assert.match(source, /data-ff-material|_syncMaterialAccent/);
  assert.match(css, /ff-generation-preview-layer/);
  assert.match(css, /forge-player-row/);
  assert.match(css, /forge-tool-pattern-cell/);
});

test("generation preview manual color overrides survive render and commit into only the selected material", () => {
  const base = plain(grid.normalizePrivateMap({ seed: "preview-seed" }, "preview-seed"));
  const preview = plain(grid.applyGenerationPreviewOverrides(base, "iron", {
    "3,4": 2, "8,9": 1, "100,2": 1, "bad": 2, "2,2": 99
  }));
  assert.equal(preview.overridesByMaterial.iron["3,4"].manual, true);
  assert.equal(preview.overridesByMaterial.iron["3,4"].colorIndex, 2);
  assert.equal(preview.overridesByMaterial.iron["3,4"].color,
    grid.getMaterialPalette(preview, "iron")[2]);
  assert.equal(preview.overridesByMaterial.iron["8,9"].colorIndex, 1);
  assert.equal(preview.overridesByMaterial.iron["100,2"], undefined);
  assert.equal(preview.overridesByMaterial.iron.bad, undefined);
  assert.equal(preview.overridesByMaterial.iron["2,2"].colorIndex,
    grid.getCellFromPrivateMap(base, "iron", 2, 2).colorIndex);
  assert.deepEqual(plain(preview.overridesByMaterial.steel), {});
  assert.deepEqual(plain(base.progressByUser), plain(preview.progressByUser));
});

test("camera drag scheduling uses a compositor transform and never invokes the 100x100 full renderer", () => {
  const runtime = createRuntimeHarness();
  const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
  const app = Object.create(App.prototype);
  const calls = { fullDraw: 0, transform: 0 };
  const canvas = { isConnected: true };
  app._applyCameraTransform = () => { calls.transform++; };
  app._draw = () => { calls.fullDraw++; };
  const original = runtime.sandbox.window.requestAnimationFrame;
  runtime.sandbox.window.requestAnimationFrame = callback => { callback(100); return 1; };
  app.constructor.viewState.set(app, { zoom: 2, ox: -120, oy: -45 });
  app._scheduleCameraDraw(canvas);
  runtime.sandbox.window.requestAnimationFrame = original;
  assert.equal(calls.transform, 1);
  assert.equal(calls.fullDraw, 0);
  assert.equal(app._renderMetrics.cameraFrameIntervals.length, 0);
});

test("render performance metrics are included in diagnostics without background polling", () => {
  const runtime = createRuntimeHarness();
  const App = runtime.sandbox.window.FantasyForge.ForgeGridApp;
  const app = Object.create(App.prototype);
  const canvas = {
    isConnected: true, width: 800, height: 600, clientWidth: 800, clientHeight: 600,
    getBoundingClientRect: () => ({ width: 800, height: 600 })
  };
  app.element = {
    querySelector: selector => selector === "#forge-grid-canvas" ? canvas : null
  };
  app._renderMetrics = {
    fullDraws: 15, partialDraws: 140, slowDraws: 2,
    lastFullDrawMs: 8.2, maxFullDrawMs: 25.4,
    samples: [5, 6, 8], cameraFrameIntervals: [16, 17, 15]
  };
  App.sharedState = grid.sanitizePublicState({ revision: 1, openedByMaterial: {} });
  runtime.ui.windows.forge = app;
  const bundle = runtime.sandbox.window.FantasyForge.diagnostics.buildDiagnosticsBundle();
  assert.equal(bundle.runtime.renderMetrics.fullDraws, 15);
  assert.equal(bundle.runtime.renderMetrics.partialDraws, 140);
  assert.equal(bundle.runtime.renderMetrics.slowDraws, 2);
  assert.equal(bundle.runtime.renderMetrics.averageFullDrawMs, 6.33);
  assert.equal(bundle.runtime.renderMetrics.estimatedCameraFps, 62.5);
});

test("GM tool-test mode and constructor brush have separate non-mutating input paths", () => {
  assert.match(template, /id="forge-tool-test-toggle"/);
  assert.match(template, /id="forge-tool-test-mastery"/);
  assert.match(template, /id="forge-tool-test-canvas"/);
  assert.match(template, /id="forge-preview-brush-toggle"/);
  assert.match(template, /id="forge-preview-brush-index"/);
  assert.match(source, /_beginGenerationPreviewStroke/);
  assert.match(source, /_finishGenerationPreviewStroke/);
  assert.match(source, /_drawGMToolTestOverlay/);
  assert.match(source, /buildPlayerRevealIndices/);
  assert.match(source, /applyGenerationPreviewOverrides/);
  assert.match(source, /previewPainting/);
  assert.match(css, /forge-preview-brush-controls/);
  assert.match(css, /forge-tool-test-controls/);
});

test("player profile windows use unique per-player IDs and visible cascade positions", () => {
  assert.match(source, /id: "fantasy-forge-player-profile-" \+ String\(userId/);
  assert.match(source, /const openProfiles = Object\.values\(ui\.windows/);
  assert.match(source, /left: 90 \+ offset, top: 70 \+ offset/);
});

test("responsive UI prevents player cards and action buttons from overflowing their containers", () => {
  assert.match(css, /ff-panel-scroll > \.ff-card/);
  assert.match(css, /forge-player-list[\s\S]*?flex: 0 0 auto/);
  assert.match(css, /forge-player-row[\s\S]*?min-height: 66px/);
  assert.match(css, /ff-top-actions[\s\S]*?grid-template-columns: minmax\(116px,1fr\) auto auto/);
  assert.match(css, /overflow-wrap: anywhere/);
  assert.match(css, /forge-custom-tool-actions[\s\S]*?min-height: 42px/);
});

test("crafting statistics and custom tool profile window expose a stable public API", () => {
  assert.match(source, /window\.FantasyForge\s*=\s*\{/);
  assert.match(source, /recordEvent: recordForgeCraftingEvent/);
  assert.match(source, /getProfile: userId => getForgeCraftingProfile/);
  assert.match(source, /scaleToolPattern:/);
  assert.match(source, /getToolFootprint:/);
  assert.match(source, /class ForgePlayerProfileApp/);
  assert.match(profileTemplate, /Профиль кузнеца/);
  assert.match(profileTemplate, /forge-profile-mastery/);
  assert.match(profileTemplate, /forge-profile-tool/);
  assert.match(profileTemplate, /toolStats/);
  assert.match(profileTemplate, /recentEvents/);
  assert.match(source, /forge-profile-save/);
  assert.match(source, /QUERY_CRAFT_EVENT/);
  assert.match(source, /scope: "world", config: false,[\s\S]*?type: Object, default: \{ schemaVersion: 1, tools: \[\], profiles: \{\} \}/);
});

