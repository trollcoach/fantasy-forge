const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(
  path.join(__dirname, "../module-source/scripts/main.js"),
  "utf8"
);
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
const plain = value => JSON.parse(JSON.stringify(value));

test("same seed and coordinate always produce the same result", () => {
  const a = plain(grid.generateCell("stage3-test-seed", "iron", 17, 42));
  const b = plain(grid.generateCell("stage3-test-seed", "iron", 17, 42));
  assert.deepEqual(a, b);
});

test("generated cells match the old v0.2.x deterministic hash", () => {
  const seed = "legacy-seed";
  const x = 21, y = 63;
  const expectedColor = ["#7f858c", "#a7b0b8", "#5f6670", "#c1c6cb"][
    grid.hashIndex(seed + ":iron", x, y, 4)
  ];
  const expectedItem = ["sword", "axe", "dagger", "mace", "bow", "armor", "shield", "helmet"][
    grid.hashIndex(seed + ":item:iron", x, y, 8)
  ];
  const cell = plain(grid.generateCell(seed, "iron", x, y));
  assert.equal(cell.color, expectedColor);
  assert.equal(cell.itemType, expectedItem);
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
  assert.equal(migrated.schemaVersion, 2);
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
