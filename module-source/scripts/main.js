const MODULE_ID = "fantasy-forge";
const SOCKET = `module.${MODULE_ID}`;
const STATE_KEY = "sharedGridState";
const SEED_KEY = "gmPrivateGridSeed";
const MAP_KEY = "gmPrivateGridData";
const GM_OPEN_SCOPE_KEY = "gmOpenScope";
const UI_THEME_KEY = "uiTheme";
const UI_CAMERA_KEY = "uiCameraState";
const UI_THEMES = ["forge", "basalt", "ember", "moonstone"];
const GRID_SIZE = 100;
const GRID_CELLS = GRID_SIZE * GRID_SIZE;
const PRIVATE_SCHEMA_VERSION = 5;
const PATTERN_LIBRARY_KEY = "gmPatternLibrary";
const CRAFTING_DATA_KEY = "craftingProfilesAndTools";
const QUERY_CRAFT_EVENT = `${MODULE_ID}.recordCraftingEvent`;
const MAX_COLOR_COUNT = GRID_CELLS;
const MAX_CRAFTING_HISTORY = 30;
const MAX_CUSTOM_TOOLS = 100;
const TOOL_PATTERN_RADIUS = 4;
const DEFAULT_FORGE_TOOL = {
  id: "standard-hammer",
  name: "Стандартный молот",
  description: "Базовый одиночный удар",
  builtin: true,
  pattern: [[0,0]]
};
const PALETTE_PAGE_SIZE = 64;
const DEFAULT_COLOR_LABEL = "Цвет";
const MAX_PATTERN_LIBRARY_STORAGE_BYTES = 4 * 1024 * 1024;
const MAX_PATTERN_LIBRARY_ENTRIES = 200;
const MAX_PATTERN_NAME_LENGTH = 80;
const QUERY_STATE = `${MODULE_ID}.getGridState`;
const QUERY_REVEAL = `${MODULE_ID}.revealCell`;
const QUERY_DIAGNOSTICS = `${MODULE_ID}.collectClientDiagnostics`;

const MATERIALS = [
  { id: "iron", label: "Железо", palette: ["#7f858c", "#a7b0b8", "#5f6670", "#c1c6cb"] },
  { id: "steel", label: "Сталь", palette: ["#5bc0de", "#8da8b8", "#d2e0e8", "#4d7186"] },
  { id: "silver", label: "Серебро", palette: ["#d9dce2", "#aeb8c6", "#f0f3f8", "#8795a8"] },
  { id: "mithril", label: "Мифрил", palette: ["#9370db", "#b49ae8", "#5bc0de", "#d6c8fa"] }
];
const ITEMS = [
  { id: "sword", label: "Меч" }, { id: "axe", label: "Топор" },
  { id: "dagger", label: "Кинжал" }, { id: "mace", label: "Булава" },
  { id: "bow", label: "Лук" }, { id: "armor", label: "Броня" },
  { id: "shield", label: "Щит" }, { id: "helmet", label: "Шлем" }
];

let revealQueue = Promise.resolve();
let craftingQueue = Promise.resolve();
let privateGridCache = null;
let privateGridPromise = null;
const progressCellCache = new Map();
let privateGridErrorNotified = false;
let publicRefreshPromise = null;
let publicRefreshQueued = false;
let publicRefreshNeedsRetry = false;
let publicRefreshTimer = null;
let socketBound = false;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function getMaterial(id) { return MATERIALS.find(m => m.id === id) ?? null; }
function isValidItemType(id) { return ITEMS.some(item => item.id === id); }
function normalizeColorLabel(value) {
  const label = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 32);
  return label || DEFAULT_COLOR_LABEL;
}
function safeColor(value, fallback = "#7f858c") {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}
function makeExtendedPaletteColor(materialId, index) {
  const material = getMaterial(materialId);
  if (!material) return "#7f858c";
  if (index < material.palette.length) return material.palette[index];

  // Grid capacity is 10,000 cells. A reversible permutation of an 18-bit
  // RGB lattice gives every extra palette index its own deterministic color.
  const slot = index - material.palette.length;
  const code = (slot * 2654435761) % 262144; // odd multiplier: permutation modulo 2^18
  const channel = value => 32 + value * 3;   // keep all channels away from near-black
  const red = channel((code >> 12) & 63);
  const green = channel((code >> 6) & 63);
  const blue = channel(code & 63);
  return "#" + [red, green, blue]
    .map(value => value.toString(16).padStart(2, "0"))
    .join("");
}

function getPalettePageBounds(totalCount, pageIndex, pageSize = PALETTE_PAGE_SIZE) {
  const count = Math.round(clampNumber(totalCount, 0, 0, MAX_COLOR_COUNT, 1));
  const size = Math.max(1, Math.round(clampNumber(pageSize, PALETTE_PAGE_SIZE, 1, 512, 1)));
  const pageCount = Math.max(1, Math.ceil(count / size));
  const page = Math.round(clampNumber(pageIndex, 0, 0, pageCount - 1, 1));
  const start = page * size;
  return { page, pageCount, start, end: Math.min(count, start + size), count };
}

function normalizeMaterialPalette(materialId, rawPalette, requestedCount) {
  const material = getMaterial(materialId);
  if (!material) return [];
  const fallbackCount = Array.isArray(rawPalette) && rawPalette.length
    ? rawPalette.length : material.palette.length;
  const count = Math.round(clampNumber(requestedCount ?? fallbackCount,
    material.palette.length, 2, MAX_COLOR_COUNT, 1));
  return Array.from({ length: count }, (_, index) =>
    safeColor(Array.isArray(rawPalette) ? rawPalette[index] : null, makeExtendedPaletteColor(materialId, index))
  );
}
function getMaterialSeed(privateMap, materialId) {
  return normalizeSeed(privateMap?.seedByMaterial?.[materialId]) || normalizeSeed(privateMap?.seed);
}
function getMaterialGeneration(privateMap, materialId) {
  return normalizeGenerationSettings(privateMap?.generationByMaterial?.[materialId] ?? privateMap?.generation);
}
function getMaterialPalette(privateMap, materialId) {
  const settings = getMaterialGeneration(privateMap, materialId);
  return normalizeMaterialPalette(materialId, privateMap?.paletteByMaterial?.[materialId], settings.colorCount);
}
function normalizeColorName(value, index) {
  const fallback = "Цвет " + (index + 1);
  const name = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 48);
  return name || fallback;
}
function normalizeMaterialColorNames(materialId, rawNames, colorCount) {
  const material = getMaterial(materialId);
  if (!material || !isPlainObject(rawNames)) return {};
  const count = Math.round(clampNumber(colorCount, material.palette.length, 2, MAX_COLOR_COUNT, 1));
  const names = {};
  for (const [rawIndex, rawName] of Object.entries(rawNames)) {
    if (!/^\d{1,4}$/.test(rawIndex)) continue;
    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 0 || index >= count) continue;
    const name = normalizeColorName(rawName, index);
    if (name !== "Цвет " + (index + 1)) names[String(index)] = name;
  }
  return names;
}
function getMaterialColorName(privateMap, materialId, colorIndex) {
  const settings = getMaterialGeneration(privateMap, materialId);
  const index = Math.round(clampNumber(colorIndex, 0, 0, settings.colorCount - 1, 1));
  const names = normalizeMaterialColorNames(
    materialId, privateMap?.colorNamesByMaterial?.[materialId], settings.colorCount
  );
  return names[String(index)] || normalizeColorName("", index);
}
function getMaterialColorNames(privateMap, materialId) {
  const settings = getMaterialGeneration(privateMap, materialId);
  const names = normalizeMaterialColorNames(
    materialId, privateMap?.colorNamesByMaterial?.[materialId], settings.colorCount
  );
  return Array.from({ length: settings.colorCount }, (_, index) =>
    names[String(index)] || normalizeColorName("", index)
  );
}
function setMaterialColorName(privateMap, materialId, colorIndex, rawName) {
  if (!privateMap || !getMaterial(materialId)) throw new Error("Не удалось определить материал палитры.");
  const settings = getMaterialGeneration(privateMap, materialId);
  const index = Math.round(clampNumber(colorIndex, -1, 0, settings.colorCount - 1, 1));
  if (index < 0 || index >= settings.colorCount) throw new Error("Недопустимый индекс цвета.");
  const names = normalizeMaterialColorNames(materialId, privateMap.colorNamesByMaterial?.[materialId], settings.colorCount);
  const name = normalizeColorName(rawName, index);
  if (name === "Цвет " + (index + 1)) delete names[String(index)];
  else names[String(index)] = name;
  return normalizePrivateMap({
    ...privateMap,
    colorNamesByMaterial: {
      ...(privateMap.colorNamesByMaterial ?? {}),
      [materialId]: names
    }
  }, getMaterialSeed(privateMap, materialId));
}
function normalizeUserId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : "";
}
function normalizeProgressIndices(rawIndices) {
  const values = Array.isArray(rawIndices) ? rawIndices : isPlainObject(rawIndices) ? Object.keys(rawIndices) : [];
  const indices = new Set();
  for (const raw of values) {
    let index = -1;
    if (Number.isInteger(raw)) index = raw;
    else if (typeof raw === "string" && /^\d{1,4}$/.test(raw)) index = Number(raw);
    else if (typeof raw === "string") {
      const match = /^(\d{1,3}),(\d{1,3})$/.exec(raw);
      if (match) {
        const x = Number(match[1]), y = Number(match[2]);
        if (x < GRID_SIZE && y < GRID_SIZE) index = y * GRID_SIZE + x;
      }
    }
    if (Number.isInteger(index) && index >= 0 && index < GRID_CELLS) indices.add(index);
    if (indices.size >= GRID_CELLS) break;
  }
  return [...indices].sort((a, b) => a - b);
}
function normalizeProgressByUser(rawProgress) {
  const progress = {};
  if (!isPlainObject(rawProgress)) return progress;
  for (const [rawUserId, rawMaterials] of Object.entries(rawProgress)) {
    const userId = normalizeUserId(rawUserId);
    if (!userId || !isPlainObject(rawMaterials)) continue;
    const materials = {};
    for (const material of MATERIALS) {
      const indices = normalizeProgressIndices(rawMaterials[material.id]);
      if (indices.length) materials[material.id] = indices;
    }
    if (Object.keys(materials).length) progress[userId] = materials;
  }
  return progress;
}
function countUserProgressCells(privateMap, userId, materialId = null) {
  const materials = privateMap?.progressByUser?.[normalizeUserId(userId)] ?? {};
  if (materialId) return normalizeProgressIndices(materials[materialId]).length;
  return MATERIALS.reduce((total, material) =>
    total + normalizeProgressIndices(materials[material.id]).length, 0);
}
function countAllProgressCells(privateMap, materialId = null) {
  return Object.keys(privateMap?.progressByUser ?? {}).reduce((total, userId) =>
    total + countUserProgressCells(privateMap, userId, materialId), 0);
}
function setUserProgressCells(privateMap, userId, materialId, rawIndices, action = "open") {
  const targetId = normalizeUserId(userId);
  if (!privateMap || !targetId || !getMaterial(materialId) || !["open", "close"].includes(action)) {
    throw new Error("Некорректные параметры изменения прогресса игрока.");
  }
  const normalized = normalizePrivateMap(privateMap, getMaterialSeed(privateMap, materialId));
  const currentUser = normalized.progressByUser[targetId] ?? {};
  const current = new Set(normalizeProgressIndices(currentUser[materialId]));
  let changed = false;
  for (const index of normalizeProgressIndices(rawIndices)) {
    if (action === "open" && !current.has(index)) {
      current.add(index);
      changed = true;
    } else if (action === "close" && current.delete(index)) {
      changed = true;
    }
  }
  if (!changed) return { map: normalized, changed: false };
  const nextMaterials = { ...currentUser };
  const indices = [...current].sort((a, b) => a - b);
  if (indices.length) nextMaterials[materialId] = indices;
  else delete nextMaterials[materialId];
  const nextProgress = { ...normalized.progressByUser };
  if (Object.keys(nextMaterials).length) nextProgress[targetId] = nextMaterials;
  else delete nextProgress[targetId];
  return {
    map: { ...normalized, progressByUser: nextProgress, progressRevision: normalized.progressRevision + 1 },
    changed: true
  };
}
function setProgressForUsers(privateMap, userIds, materialId, rawIndices, action = "open") {
  if (!privateMap || !getMaterial(materialId) || !["open", "close"].includes(action)) {
    throw new Error("Некорректные параметры массового изменения прогресса.");
  }
  const normalized = normalizePrivateMap(privateMap, getMaterialSeed(privateMap, materialId));
  const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(normalizeUserId).filter(Boolean))];
  const indices = normalizeProgressIndices(rawIndices);
  if (!ids.length || !indices.length) return { map: normalized, changed: false, affectedUsers: [] };

  const nextProgress = { ...normalized.progressByUser };
  let changed = false;
  for (const userId of ids) {
    const currentUser = nextProgress[userId] ?? {};
    const current = new Set(normalizeProgressIndices(currentUser[materialId]));
    let userChanged = false;
    for (const index of indices) {
      if (action === "open" && !current.has(index)) {
        current.add(index);
        userChanged = true;
      } else if (action === "close" && current.delete(index)) {
        userChanged = true;
      }
    }
    if (!userChanged) continue;

    changed = true;
    const nextMaterials = { ...currentUser };
    const nextIndices = [...current].sort((a, b) => a - b);
    if (nextIndices.length) nextMaterials[materialId] = nextIndices;
    else delete nextMaterials[materialId];
    if (Object.keys(nextMaterials).length) nextProgress[userId] = nextMaterials;
    else delete nextProgress[userId];
  }
  if (!changed) return { map: normalized, changed: false, affectedUsers: ids };
  return {
    map: {
      ...normalized,
      progressByUser: nextProgress,
      progressRevision: normalized.progressRevision + 1
    },
    changed: true,
    affectedUsers: ids
  };
}
function buildPlayersProgressOverlay(privateMap, materialId, users = []) {
  if (!privateMap || !getMaterial(materialId)) return {};
  const playerIds = new Set(
    (Array.isArray(users) ? users : [])
      .filter(user => user && !user.isGM && !user.isBanned)
      .map(user => normalizeUserId(user.id))
      .filter(Boolean)
  );
  const counts = {};
  for (const [userId, materials] of Object.entries(privateMap.progressByUser ?? {})) {
    if (!playerIds.has(userId)) continue;
    for (const index of normalizeProgressIndices(materials?.[materialId])) {
      const key = (index % GRID_SIZE) + "," + Math.floor(index / GRID_SIZE);
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  return counts;
}
function buildPlayersProgressDetails(privateMap, materialId, users = []) {
  if (!privateMap || !getMaterial(materialId)) return {};
  const playerById = new Map(
    (Array.isArray(users) ? users : [])
      .filter(user => user && !user.isGM && !user.isBanned)
      .map(user => [normalizeUserId(user.id), String(user.name || user.id || "Игрок")])
      .filter(([id]) => Boolean(id))
  );
  const details = {};
  for (const [userId, materials] of Object.entries(privateMap.progressByUser ?? {})) {
    const label = playerById.get(userId);
    if (!label) continue;
    for (const index of normalizeProgressIndices(materials?.[materialId])) {
      const key = (index % GRID_SIZE) + "," + Math.floor(index / GRID_SIZE);
      (details[key] ??= []).push(label);
    }
  }
  for (const labels of Object.values(details)) labels.sort((a, b) => a.localeCompare(b, "ru"));
  return details;
}
function copyUserProgress(privateMap, sourceUserId, targetUserId, materialId = null, mode = "replace") {
  const sourceId = normalizeUserId(sourceUserId), targetId = normalizeUserId(targetUserId);
  if (!privateMap || !sourceId || !targetId || sourceId === targetId ||
      (materialId !== null && !getMaterial(materialId)) ||
      !["replace", "add"].includes(mode)) {
    throw new Error("Выбери двух разных пользователей, корректную сетку и способ переноса.");
  }
  const normalized = normalizePrivateMap(privateMap, privateMap.seed);
  const source = normalized.progressByUser[sourceId] ?? {};
  const target = normalized.progressByUser[targetId] ?? {};
  // Add mode starts from the recipient's complete progress. Replace mode
  // intentionally preserves the previous per-material / all-material behavior.
  const copied = mode === "add" || materialId ? { ...target } : {};
  const materialsToCopy = materialId ? [getMaterial(materialId)] : MATERIALS;
  let addedCells = 0;
  for (const material of materialsToCopy) {
    const sourceIndices = normalizeProgressIndices(source[material.id]);
    if (mode === "add") {
      const merged = new Set(normalizeProgressIndices(target[material.id]));
      const beforeCount = merged.size;
      for (const index of sourceIndices) merged.add(index);
      addedCells += merged.size - beforeCount;
      const indices = [...merged].sort((a, b) => a - b);
      if (indices.length) copied[material.id] = indices;
      else delete copied[material.id];
    } else if (sourceIndices.length) {
      copied[material.id] = sourceIndices;
    } else {
      delete copied[material.id];
    }
  }
  const before = JSON.stringify(target);
  const after = JSON.stringify(copied);
  if (before === after) {
    return { map: normalized, changed: false, copiedMaterials: [], mode, addedCells: 0 };
  }
  const nextProgress = { ...normalized.progressByUser };
  if (Object.keys(copied).length) nextProgress[targetId] = copied;
  else delete nextProgress[targetId];
  return {
    map: { ...normalized, progressByUser: nextProgress, progressRevision: normalized.progressRevision + 1 },
    changed: true,
    copiedMaterials: materialsToCopy.map(material => material.id),
    mode,
    addedCells
  };
}
function resetUserProgressForMaterial(privateMap, materialId) {
  if (!privateMap || !getMaterial(materialId)) return { map: privateMap, changed: false };
  const normalized = normalizePrivateMap(privateMap, getMaterialSeed(privateMap, materialId));
  let changed = false;
  const nextProgress = {};
  for (const [userId, rawMaterials] of Object.entries(normalized.progressByUser)) {
    const materials = { ...rawMaterials };
    if (normalizeProgressIndices(materials[materialId]).length) {
      delete materials[materialId];
      changed = true;
    }
    if (Object.keys(materials).length) nextProgress[userId] = materials;
  }
  if (!changed) return { map: normalized, changed: false };
  return {
    map: { ...normalized, progressByUser: nextProgress, progressRevision: normalized.progressRevision + 1 },
    changed: true
  };
}
function migrateLegacySharedProgress(privateMap, legacyState, userIds = []) {
  const normalized = normalizePrivateMap(privateMap, privateMap?.seed);
  if (normalized.progressSchemaVersion >= 1) return normalized;
  const legacy = sanitizePublicState(legacyState);
  const legacyByMaterial = {};
  let hasLegacyProgress = false;
  for (const material of MATERIALS) {
    const indices = Object.keys(legacy.openedByMaterial[material.id] ?? {}).map(key => {
      const match = /^(\d{1,3}),(\d{1,3})$/.exec(key);
      return match ? Number(match[2]) * GRID_SIZE + Number(match[1]) : -1;
    }).filter(index => Number.isInteger(index) && index >= 0 && index < GRID_CELLS);
    if (indices.length) {
      legacyByMaterial[material.id] = normalizeProgressIndices(indices);
      hasLegacyProgress = true;
    }
  }
  const ids = [...new Set(userIds.map(normalizeUserId).filter(Boolean))];
  if (!ids.length && normalizeUserId(game.user?.id)) ids.push(game.user.id);
  const progress = { ...normalized.progressByUser };
  if (hasLegacyProgress) {
    for (const userId of ids) {
      if (progress[userId]) continue;
      progress[userId] = JSON.parse(JSON.stringify(legacyByMaterial));
    }
  }
  return {
    ...normalized,
    progressSchemaVersion: 1,
    progressByUser: progress,
    // Preserve a non-zero world marker when legacy discoveries existed, even
    // if the old revision counter was absent or zero.
    progressRevision: Math.max(normalized.progressRevision, legacy.revision || 0, hasLegacyProgress ? 1 : 0)
  };
}
function buildUserProgressView(privateMap, userId) {
  const targetId = normalizeUserId(userId);
  const openedByMaterial = Object.fromEntries(MATERIALS.map(material => [material.id, {}]));
  if (!privateMap || !targetId) {
    return sanitizePublicState({ revision: privateMap?.progressRevision ?? 0, userId: targetId, openedByMaterial });
  }
  const userProgress = privateMap.progressByUser?.[targetId] ?? {};
  for (const material of MATERIALS) {
    const indices = normalizeProgressIndices(userProgress[material.id]);
    if (!indices.length) continue;
    const palette = getMaterialPalette(privateMap, material.id);
    const generation = getMaterialGeneration(privateMap, material.id);
    const settings = { ...generation, palette };
    const seed = getMaterialSeed(privateMap, material.id);
    const overrides = privateMap.overridesByMaterial?.[material.id] ?? {};
    const colorNames = privateMap.colorNamesByMaterial?.[material.id] ?? {};
    const gridSignature = JSON.stringify({ seed, generation, palette, overrides, colorNames });
    let cached = progressCellCache.get(material.id);
    if (!cached || cached.signature !== gridSignature) {
      cached = {
        signature: gridSignature,
        resolver: createPatchColorResolver(seed, material.id, settings),
        cells: new Map()
      };
      progressCellCache.set(material.id, cached);
      if (progressCellCache.size > MATERIALS.length * 2) {
        for (const key of progressCellCache.keys()) {
          if (key !== material.id) progressCellCache.delete(key);
        }
      }
    }
    const opened = openedByMaterial[material.id];
    for (const index of indices) {
      const x = index % GRID_SIZE, y = Math.floor(index / GRID_SIZE);
      let cell = cached.cells.get(index);
      if (!cell) {
        cell = getCellFromPrivateMap(privateMap, material.id, x, y, cached.resolver, palette);
        if (cell) cached.cells.set(index, cell);
      }
      if (cell) opened[x + "," + y] = cell;
    }
  }
  return sanitizePublicState({
    schemaVersion: 3,
    revision: privateMap.progressRevision,
    userId: targetId,
    openedByMaterial,
    colorNamesByMaterial: privateMap.colorNamesByMaterial
  });
}

function makeSeed() {
  try {
    const bytes = new Uint32Array(4);
    globalThis.crypto?.getRandomValues?.(bytes);
    if (bytes.some(value => value !== 0)) {
      return Array.from(bytes, value => value.toString(16).padStart(8, "0")).join("");
    }
  } catch (error) {
    console.debug("[Fantasy Forge] Secure random seed unavailable; using fallback.", error);
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
function normalizeSeed(value) {
  return typeof value === "string" ? value.trim().slice(0, 128) : "";
}

// Retains the v0.2.x hash so old seeds generate exactly the same hidden cells.
function hashIndex(seed, x, y, count) {
  let hash = 2166136261;
  const input = `${seed}:${x}:${y}`;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % count;
}

// GM-configurable deterministic generation profiles.
const GENERATION_DEFAULTS = Object.freeze({
  profile: "classic",
  patchScale: 18,
  edgeRoughness: 5.5,
  edgeDetail: 0,
  detailScale: 10,
  stretch: 1,
  colorCount: 4
});
const GENERATION_PROFILES = Object.freeze({
  classic: { warpPeriod: 25, warpMultiplier: 1, detailMultiplier: 1, detailPeriodMultiplier: 1, stretchX: 1 },
  soft: { warpPeriod: 36, warpMultiplier: 0.55, detailMultiplier: 0.35, detailPeriodMultiplier: 1.45, stretchX: 1 },
  rugged: { warpPeriod: 13, warpMultiplier: 1.35, detailMultiplier: 1.3, detailPeriodMultiplier: 0.65, stretchX: 1 },
  ridges: { warpPeriod: 32, warpMultiplier: 0.75, detailMultiplier: 0.5, detailPeriodMultiplier: 1.1, stretchX: 1.8 }
});

function clampNumber(value, fallback, min, max, step = 1) {
  const numeric = Number(value);
  const safe = Number.isFinite(numeric) ? Math.min(max, Math.max(min, numeric)) : fallback;
  const decimalPlaces = String(step).split(".")[1]?.length ?? 0;
  return Number((Math.round(safe / step) * step).toFixed(decimalPlaces));
}
function normalizeGenerationSettings(rawSettings) {
  const raw = isPlainObject(rawSettings) ? rawSettings : {};
  const profile = Object.prototype.hasOwnProperty.call(GENERATION_PROFILES, raw.profile)
    ? raw.profile
    : GENERATION_DEFAULTS.profile;
  return {
    profile,
    patchScale: clampNumber(raw.patchScale, GENERATION_DEFAULTS.patchScale, 4, 36, 1),
    edgeRoughness: clampNumber(raw.edgeRoughness, GENERATION_DEFAULTS.edgeRoughness, 0, 12, 0.5),
    edgeDetail: clampNumber(raw.edgeDetail, GENERATION_DEFAULTS.edgeDetail, 0, 8, 0.5),
    detailScale: clampNumber(raw.detailScale, GENERATION_DEFAULTS.detailScale, 4, 20, 1),
    stretch: clampNumber(raw.stretch, GENERATION_DEFAULTS.stretch, 1, 3, 0.1),
    colorCount: Math.round(clampNumber(raw.colorCount, GENERATION_DEFAULTS.colorCount, 2, MAX_COLOR_COUNT, 1))
  };
}

function hashUnit(seed, x, y) {
  return hashIndex(seed, x, y, 100000) / 99999;
}
function smoothNoise2D(seed, x, y, period) {
  const gx = Math.floor(x / period), gy = Math.floor(y / period);
  const tx = x / period - gx, ty = y / period - gy;
  const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
  const a = hashUnit(seed, gx, gy), b = hashUnit(seed, gx + 1, gy);
  const c = hashUnit(seed, gx, gy + 1), d = hashUnit(seed, gx + 1, gy + 1);
  const top = a + (b - a) * sx, bottom = c + (d - c) * sx;
  return (top + (bottom - top) * sy) * 2 - 1;
}

// A resolver caches Voronoi sites. Preview and actual cell generation share it.
function createPatchColorResolver(seed, materialId, rawSettings = GENERATION_DEFAULTS) {
  const material = getMaterial(materialId);
  if (!material) return () => 0;

  const settings = normalizeGenerationSettings(rawSettings);
  const profile = GENERATION_PROFILES[settings.profile];
  const fieldSeed = String(seed) + ":camouflage:" + materialId;
  const spacing = settings.patchScale;
  const effectiveStretch = settings.stretch * profile.stretchX;
  const siteCache = new Map();

  function getSite(gx, gy) {
    const key = gx + "," + gy;
    let site = siteCache.get(key);
    if (site) return site;
    const jitterX = (hashIndex(fieldSeed + ":site-x", gx, gy, 10001) / 10000 - 0.5) * 8;
    const jitterY = (hashIndex(fieldSeed + ":site-y", gx, gy, 10001) / 10000 - 0.5) * 8;
    site = {
      x: (gx + 0.5) * spacing + jitterX,
      y: (gy + 0.5) * spacing + jitterY
    };
    siteCache.set(key, site);
    return site;
  }

  return (x, y) => {
    const warpX = smoothNoise2D(fieldSeed + ":warp-x", x, y, profile.warpPeriod) *
      settings.edgeRoughness * profile.warpMultiplier;
    const warpY = smoothNoise2D(fieldSeed + ":warp-y", x, y, profile.warpPeriod) *
      settings.edgeRoughness * profile.warpMultiplier;
    const detailStrength = settings.edgeDetail * profile.detailMultiplier;
    const detailPeriod = Math.max(3, settings.detailScale * profile.detailPeriodMultiplier);
    const detailX = detailStrength > 0
      ? smoothNoise2D(fieldSeed + ":detail-x", x, y, detailPeriod) * detailStrength
      : 0;
    const detailY = detailStrength > 0
      ? smoothNoise2D(fieldSeed + ":detail-y", x, y, detailPeriod) * detailStrength
      : 0;

    const px = (x + warpX + detailX) / effectiveStretch;
    const py = y + warpY + detailY;
    const baseX = Math.floor(px / spacing), baseY = Math.floor(py / spacing);
    let nearest = Infinity, siteX = 0, siteY = 0;

    for (let gy = baseY - 2; gy <= baseY + 2; gy++) {
      for (let gx = baseX - 2; gx <= baseX + 2; gx++) {
        const site = getSite(gx, gy);
        const dx = px - site.x, dy = py - site.y;
        const distance = dx * dx + dy * dy;
        if (distance < nearest) {
          nearest = distance;
          siteX = gx;
          siteY = gy;
        }
      }
    }
    return hashIndex(fieldSeed + ":patch-color", siteX, siteY, settings.colorCount);
  };
}
function getPatchColorIndex(seed, materialId, x, y, settings = GENERATION_DEFAULTS) {
  return createPatchColorResolver(seed, materialId, settings)(x, y);
}

function renderPatternPreview(canvas, seed, materialId, rawSettings, rawPalette, rawOverrides = null) {
  if (!canvas || !getMaterial(materialId)) return null;
  const settings = normalizeGenerationSettings(rawSettings);
  const palette = normalizeMaterialPalette(materialId, rawPalette, settings.colorCount);
  const overrides = isPlainObject(rawOverrides) ? rawOverrides : {};
  const cssSize = Math.max(180, Math.min(600, canvas.clientWidth || 300));
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  const pixelSize = Math.round(cssSize * dpr);
  if (canvas.width !== pixelSize) canvas.width = pixelSize;
  if (canvas.height !== pixelSize) canvas.height = pixelSize;
  const context = canvas.getContext("2d");
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, pixelSize, pixelSize);
  context.fillStyle = "#20232a";
  context.fillRect(0, 0, pixelSize, pixelSize);
  context.imageSmoothingEnabled = false;
  const resolveColor = createPatchColorResolver(seed, materialId, settings);
  for (let y = 0; y < GRID_SIZE; y++) {
    const top = Math.round(y * pixelSize / GRID_SIZE);
    const bottom = Math.round((y + 1) * pixelSize / GRID_SIZE);
    for (let x = 0; x < GRID_SIZE; x++) {
      const key = x + "," + y;
      const rawIndex = overrides[key];
      const index = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < palette.length
        ? rawIndex : resolveColor(x, y);
      const left = Math.round(x * pixelSize / GRID_SIZE);
      const right = Math.round((x + 1) * pixelSize / GRID_SIZE);
      context.fillStyle = palette[index];
      context.fillRect(left, top, right - left, bottom - top);
    }
  }
  context.fillStyle = "rgba(255,255,255,.16)";
  for (let index = 0; index <= GRID_SIZE; index++) {
    const edge = Math.round(index * pixelSize / GRID_SIZE);
    context.fillRect(edge, 0, 1, pixelSize);
    context.fillRect(0, edge, pixelSize, 1);
  }
  return { seed, materialId, settings, overridesCount: Object.keys(overrides).length };
}
function generateCell(seed, materialId, x, y, generationSettings = GENERATION_DEFAULTS, colorResolver = null) {
  const material = getMaterial(materialId);
  if (!material || !Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) return null;
  const colorCount = Math.round(clampNumber(
    generationSettings?.colorCount, GENERATION_DEFAULTS.colorCount, 2, MAX_COLOR_COUNT, 1
  ));
  const palette = Array.isArray(generationSettings?.palette) &&
    generationSettings.palette.length === colorCount
      ? generationSettings.palette
      : normalizeMaterialPalette(materialId, generationSettings?.palette, colorCount);
  const colorIndex = colorResolver
    ? colorResolver(x, y)
    : getPatchColorIndex(seed, material.id, x, y, generationSettings);
  const itemIndex = hashIndex(seed + ":item:" + material.id, x, y, ITEMS.length);
  const item = ITEMS[itemIndex];
  return {
    x, y, color: palette[colorIndex], colorIndex,
    colorName: normalizeColorName("", colorIndex),
    result: material.label + ": " + item.label, itemType: item.id
  };
}
function normalizeCell(cell, materialId, x, y, paletteLength = MAX_COLOR_COUNT) {
  const material = getMaterial(materialId);
  if (!material || !isPlainObject(cell) || !Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) return null;
  return {
    x, y,
    color: safeColor(cell.color, material.palette[0]),
    colorIndex: Number.isInteger(cell.colorIndex) && cell.colorIndex >= 0 && cell.colorIndex < paletteLength ? cell.colorIndex : null,
    colorName: typeof cell.colorName === "string"
      ? normalizeColorName(cell.colorName, Number.isInteger(cell.colorIndex) ? cell.colorIndex : 0)
      : normalizeColorName("", Number.isInteger(cell.colorIndex) ? cell.colorIndex : 0),
    result: String(cell.result ?? "").slice(0, 160),
    itemType: isValidItemType(cell.itemType) ? cell.itemType : ITEMS[0].id
  };
}
function normalizePrivateMap(rawMap, seed) {
  const mapSeed = normalizeSeed(rawMap?.seed) || normalizeSeed(seed);
  const baseGeneration = normalizeGenerationSettings(rawMap?.generation);
  const normalized = {
    schemaVersion: PRIVATE_SCHEMA_VERSION,
    seed: mapSeed,
    generation: baseGeneration,
    seedByMaterial: Object.fromEntries(MATERIALS.map(material => [
      material.id, normalizeSeed(rawMap?.seedByMaterial?.[material.id]) || mapSeed
    ])),
    generationByMaterial: Object.fromEntries(MATERIALS.map(material => [
      material.id, normalizeGenerationSettings(rawMap?.generationByMaterial?.[material.id] ?? rawMap?.generation)
    ])),
    paletteByMaterial: {},
    colorNamesByMaterial: {},
    progressSchemaVersion: Number.isInteger(rawMap?.progressSchemaVersion) ? rawMap.progressSchemaVersion : 0,
    progressRevision: Number.isSafeInteger(rawMap?.progressRevision) && rawMap.progressRevision >= 0
      ? rawMap.progressRevision : 0,
    progressByUser: normalizeProgressByUser(rawMap?.progressByUser),
    overridesByMaterial: Object.fromEntries(MATERIALS.map(material => [material.id, {}]))
  };
  if (!isPlainObject(rawMap)) {
    for (const material of MATERIALS) {
      normalized.paletteByMaterial[material.id] = normalizeMaterialPalette(
        material.id, null, normalized.generationByMaterial[material.id].colorCount
      );
    }
    return normalized;
  }

  for (const material of MATERIALS) {
    normalized.paletteByMaterial[material.id] = normalizeMaterialPalette(
      material.id,
      rawMap.paletteByMaterial?.[material.id],
      normalized.generationByMaterial[material.id].colorCount
    );
    normalized.colorNamesByMaterial[material.id] = normalizeMaterialColorNames(
      material.id,
      rawMap.colorNamesByMaterial?.[material.id],
      normalized.generationByMaterial[material.id].colorCount
    );
  }

  const normalizeOverrides = (material, source) => {
    if (!isPlainObject(source)) return;
    const palette = normalized.paletteByMaterial[material.id];
    let accepted = 0;
    for (const [key, value] of Object.entries(source)) {
      if (accepted >= GRID_CELLS) break;
      const match = /^(\d{1,3}),(\d{1,3})$/.exec(key);
      if (!match) continue;
      const x = Number(match[1]), y = Number(match[2]);
      if (x >= GRID_SIZE || y >= GRID_SIZE) continue;
      const cell = normalizeCell(value, material.id, x, y, palette.length);
      if (!cell) continue;
      if (Number.isInteger(cell.colorIndex)) cell.color = palette[cell.colorIndex];
      cell.manual = true;
      normalized.overridesByMaterial[material.id][x + "," + y] = cell;
      accepted++;
    }
  };

  if (isPlainObject(rawMap.overridesByMaterial)) {
    for (const material of MATERIALS) {
      normalizeOverrides(material, rawMap.overridesByMaterial[material.id]);
    }
    return normalized;
  }

  if (isPlainObject(rawMap.cellsByMaterial)) {
    for (const material of MATERIALS) {
      const source = rawMap.cellsByMaterial[material.id];
      if (!isPlainObject(source)) continue;
      const manual = {};
      for (const [key, value] of Object.entries(source)) {
        if (value?.manual === true) manual[key] = value;
      }
      normalizeOverrides(material, manual);
    }
  }
  return normalized;
}
function sanitizePublicState(rawState) {
  const state = isPlainObject(rawState) ? rawState : {};
  const result = {
    schemaVersion: 3,
    revision: Number.isSafeInteger(state.revision) && state.revision >= 0 ? state.revision : 0,
    userId: normalizeUserId(state.userId),
    colorNamesByMaterial: {},
    openedByMaterial: Object.fromEntries(MATERIALS.map(m => [m.id, {}]))
  };
  if (isPlainObject(state.colorNamesByMaterial)) {
    for (const material of MATERIALS) {
      result.colorNamesByMaterial[material.id] = normalizeMaterialColorNames(
        material.id, state.colorNamesByMaterial[material.id], MAX_COLOR_COUNT
      );
    }
  }

  for (const material of MATERIALS) {
    const source = state.openedByMaterial?.[material.id];
    if (!isPlainObject(source)) continue;
    let accepted = 0;
    for (const [key, value] of Object.entries(source)) {
      if (accepted >= GRID_CELLS) break;
      const match = /^(\d{1,3}),(\d{1,3})$/.exec(key);
      if (!match) continue;
      const x = Number(match[1]), y = Number(match[2]);
      if ((value?.x !== undefined && Number(value.x) !== x) ||
          (value?.y !== undefined && Number(value.y) !== y)) continue;
      const cell = normalizeCell(value, material.id, x, y);
      if (!cell) continue;
      const canonicalKey = `${x},${y}`;
      if (result.openedByMaterial[material.id][canonicalKey]) continue;
      result.openedByMaterial[material.id][canonicalKey] = cell;
      accepted++;
    }
  }

  // Backward compatibility with the earliest single-grid state structure.
  if (!Object.values(result.openedByMaterial).some(cells => Object.keys(cells).length) &&
      isPlainObject(state.opened)) {
    for (const [key, value] of Object.entries(state.opened)) {
      const match = /^(\d{1,3}),(\d{1,3})$/.exec(key);
      const x = Number(value?.x ?? match?.[1]), y = Number(value?.y ?? match?.[2]);
      const materialId = getMaterial(value?.material)?.id ?? "iron";
      const cell = normalizeCell(value, materialId, x, y);
      if (cell) result.openedByMaterial[materialId][`${x},${y}`] = cell;
    }
  }
  return result;
}

function normalizePatternLibrary(rawLibrary) {
  if (!Array.isArray(rawLibrary)) return [];
  const normalized = [];
  for (const raw of rawLibrary) {
    if (!isPlainObject(raw) || normalized.length >= MAX_PATTERN_LIBRARY_ENTRIES) break;
    const name = String(raw.name ?? "").trim().slice(0, MAX_PATTERN_NAME_LENGTH);
    const targetType = raw.targetType === "attributes" ? "attributes" : "material";
    const material = targetType === "material" ? getMaterial(raw.materialId) : null;
    if (!name || (targetType === "material" && !material)) continue;

    if (targetType === "attributes") {
      const targetId = String(raw.targetId ?? "").trim().slice(0, 80);
      const seed = normalizeSeed(raw.seed);
      if (!targetId || !seed) continue;
      normalized.push({
        id: String(raw.id ?? "pattern-" + normalized.length).slice(0, 80),
        name, targetType, targetId, seed,
        createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0,
        payload: isPlainObject(raw.payload) ? raw.payload : {}
      });
      continue;
    }

    const generation = normalizeGenerationSettings(raw.generation);
    const seed = normalizeSeed(raw.seed);
    if (!seed) continue;
    const palette = normalizeMaterialPalette(material.id, raw.palette, generation.colorCount);
    const overrides = {};
    if (isPlainObject(raw.overrides)) {
      let accepted = 0;
      for (const [key, value] of Object.entries(raw.overrides)) {
        if (accepted >= GRID_CELLS) break;
        const match = /^(\d{1,3}),(\d{1,3})$/.exec(key);
        if (!match) continue;
        const x = Number(match[1]), y = Number(match[2]);
        if (x >= GRID_SIZE || y >= GRID_SIZE) continue;
        const cell = normalizeCell(value, material.id, x, y, palette.length);
        if (!cell) continue;
        if (Number.isInteger(cell.colorIndex)) cell.color = palette[cell.colorIndex];
        cell.manual = true;
        overrides[key] = cell;
        accepted++;
      }
    }
    normalized.push({
      id: String(raw.id ?? "pattern-" + normalized.length).slice(0, 80),
      name, targetType, materialId: material.id, seed, generation, palette, overrides,
      colorNames: normalizeMaterialColorNames(material.id, raw.colorNames, generation.colorCount),
      createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0
    });
  }
  return normalized;
}
function savePatternToLibrary(rawLibrary, privateMap, materialId, rawName) {
  const name = String(rawName ?? "").trim().slice(0, MAX_PATTERN_NAME_LENGTH);
  if (!name) throw new Error("Укажи название паттерна перед сохранением.");
  if (!getMaterial(materialId) || !privateMap) throw new Error("Не удалось определить текущую сетку материала.");
  const library = normalizePatternLibrary(rawLibrary);
  if (library.some(entry =>
    entry.targetType === "material" &&
    entry.name.localeCompare(name, "ru", { sensitivity: "accent" }) === 0
  )) {
    throw new Error("Паттерн с таким названием уже есть в библиотеке.");
  }
  if (library.length >= MAX_PATTERN_LIBRARY_ENTRIES) {
    throw new Error("Библиотека заполнена. Максимум " + MAX_PATTERN_LIBRARY_ENTRIES + " паттернов.");
  }
  const palette = getMaterialPalette(privateMap, materialId);
  const overrides = {};
  for (const [key, cell] of Object.entries(privateMap.overridesByMaterial?.[materialId] ?? {})) {
    if (Object.keys(overrides).length >= GRID_CELLS) break;
    overrides[key] = cell;
  }
  const pattern = {
    id: makeSeed(),
    name,
    targetType: "material",
    materialId,
    seed: getMaterialSeed(privateMap, materialId),
    generation: getMaterialGeneration(privateMap, materialId),
    palette,
    overrides,
    colorNames: normalizeMaterialColorNames(
      materialId, privateMap.colorNamesByMaterial?.[materialId], getMaterialGeneration(privateMap, materialId).colorCount
    ),
    createdAt: Date.now()
  };
  if (!pattern.seed) throw new Error("У текущего материала нет применённого seed.");
  const updated = [...library, pattern];
  const estimatedBytes = JSON.stringify(updated).length * 2;
  if (estimatedBytes > MAX_PATTERN_LIBRARY_STORAGE_BYTES) {
    throw new Error("Библиотека превысит безопасный лимит хранения 4 МБ. Удали старые паттерны или сохрани сетку с меньшим количеством ручных правок.");
  }
  return updated;
}
function applyLibraryPatternToMaterial(privateMap, rawPattern, targetMaterialId) {
  const pattern = normalizePatternLibrary([rawPattern])[0];
  if (!privateMap || !pattern || pattern.targetType !== "material" || !getMaterial(targetMaterialId)) {
    throw new Error("Невозможно применить выбранный паттерн к этому материалу.");
  }
  const nextMap = {
    ...privateMap,
    seed: pattern.seed,
    generation: pattern.generation,
    seedByMaterial: { ...(privateMap.seedByMaterial ?? {}), [targetMaterialId]: pattern.seed },
    generationByMaterial: { ...(privateMap.generationByMaterial ?? {}), [targetMaterialId]: pattern.generation },
    paletteByMaterial: { ...(privateMap.paletteByMaterial ?? {}), [targetMaterialId]: [...pattern.palette] },
    colorNamesByMaterial: {
      ...(privateMap.colorNamesByMaterial ?? {}),
      [targetMaterialId]: normalizeMaterialColorNames(targetMaterialId, pattern.colorNames, pattern.generation.colorCount)
    },
    overridesByMaterial: {
      ...(privateMap.overridesByMaterial ?? {}),
      [targetMaterialId]: JSON.parse(JSON.stringify(pattern.overrides))
    }
  };
  return normalizePrivateMap(nextMap, pattern.seed);
}
function sameMaterialGridDefinition(firstMap, secondMap, materialId) {
  if (!getMaterial(materialId)) return false;
  return getMaterialSeed(firstMap, materialId) === getMaterialSeed(secondMap, materialId) &&
    JSON.stringify(getMaterialGeneration(firstMap, materialId)) ===
      JSON.stringify(getMaterialGeneration(secondMap, materialId)) &&
    JSON.stringify(getMaterialPalette(firstMap, materialId)) ===
      JSON.stringify(getMaterialPalette(secondMap, materialId)) &&
    JSON.stringify(firstMap?.overridesByMaterial?.[materialId] ?? {}) ===
      JSON.stringify(secondMap?.overridesByMaterial?.[materialId] ?? {});
}
function replaceMaterialGrid(privateMap, materialId, options = {}) {
  if (!privateMap || !getMaterial(materialId)) {
    throw new Error("Невозможно заменить сетку неизвестного материала.");
  }
  const current = normalizePrivateMap(privateMap, getMaterialSeed(privateMap, materialId));
  const seed = normalizeSeed(options.seed);
  if (!seed) throw new Error("Для создания сетки требуется непустой seed.");
  const generation = normalizeGenerationSettings(options.generation);
  const palette = normalizeMaterialPalette(materialId, options.palette, generation.colorCount);
  const colorNames = normalizeMaterialColorNames(materialId, options.colorNames ?? current.colorNamesByMaterial?.[materialId], generation.colorCount);
  const changed = getMaterialSeed(current, materialId) !== seed ||
    JSON.stringify(getMaterialGeneration(current, materialId)) !== JSON.stringify(generation) ||
    JSON.stringify(getMaterialPalette(current, materialId)) !== JSON.stringify(palette);
  const nextMap = {
    ...current,
    seed,
    generation,
    seedByMaterial: { ...current.seedByMaterial, [materialId]: seed },
    generationByMaterial: { ...current.generationByMaterial, [materialId]: generation },
    paletteByMaterial: { ...current.paletteByMaterial, [materialId]: palette },
    colorNamesByMaterial: { ...current.colorNamesByMaterial, [materialId]: colorNames },
    overridesByMaterial: {
      ...current.overridesByMaterial,
      [materialId]: changed ? {} : JSON.parse(JSON.stringify(current.overridesByMaterial?.[materialId] ?? {}))
    }
  };
  return { map: normalizePrivateMap(nextMap, seed), changed };
}
function applyGenerationPreviewOverrides(privateMap, materialId, rawOverrides) {
  if (!privateMap || !getMaterial(materialId) || !isPlainObject(rawOverrides)) return privateMap;
  const entries = Object.entries(rawOverrides).filter(([key, colorIndex]) => {
    const match = /^(\d{1,3}),(\d{1,3})$/.exec(key);
    return Boolean(match && Number(match[1]) < GRID_SIZE && Number(match[2]) < GRID_SIZE &&
      Number.isInteger(colorIndex));
  });
  if (!entries.length) return privateMap;
  const palette = getMaterialPalette(privateMap, materialId);
  const resolver = createPatchColorResolver(getMaterialSeed(privateMap, materialId), materialId,
    { ...getMaterialGeneration(privateMap, materialId), palette });
  const overrides = { ...(privateMap.overridesByMaterial?.[materialId] ?? {}) };
  for (const [key, rawIndex] of entries) {
    const colorIndex = Math.round(clampNumber(rawIndex, 0, 0, palette.length - 1, 1));
    const [x, y] = key.split(",").map(Number);
    const cell = getCellFromPrivateMap(privateMap, materialId, x, y, resolver, palette);
    if (cell) overrides[key] = { ...cell, color: palette[colorIndex], colorIndex, manual: true };
  }
  return normalizePrivateMap({
    ...privateMap,
    overridesByMaterial: { ...(privateMap.overridesByMaterial ?? {}), [materialId]: overrides }
  }, getMaterialSeed(privateMap, materialId));
}

function rebuildOpenedCellsForMaterial(rawState, privateMap, materialId) {
  const state = sanitizePublicState(rawState);
  if (!getMaterial(materialId) || !privateMap) return state;
  const opened = state.openedByMaterial[materialId];
  let changed = false;
  for (const [key, previousCell] of Object.entries(opened)) {
    const match = /^(\d+),(\d+)$/.exec(key);
    if (!match) continue;
    const x = Number(match[1]), y = Number(match[2]);
    const cell = getCellFromPrivateMap(privateMap, materialId, x, y);
    if (!cell) continue;
    if (JSON.stringify(previousCell) !== JSON.stringify(cell)) {
      opened[key] = cell;
      changed = true;
    }
  }
  if (changed) state.revision += 1;
  return state;
}
function getUsedPaletteIndices(privateMap, materialId) {
  if (!privateMap || !getMaterial(materialId)) return [];
  const palette = getMaterialPalette(privateMap, materialId);
  const settings = { ...getMaterialGeneration(privateMap, materialId), palette };
  const seed = getMaterialSeed(privateMap, materialId);
  const resolver = createPatchColorResolver(seed, materialId, settings);
  const used = new Set();
  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      const cell = getCellFromPrivateMap(privateMap, materialId, x, y, resolver, palette);
      if (Number.isInteger(cell?.colorIndex)) used.add(cell.colorIndex);
    }
  }
  return [...used].sort((a, b) => a - b);
}
function deletePatternFromLibrary(rawLibrary, patternId) {
  return normalizePatternLibrary(rawLibrary).filter(pattern => pattern.id !== patternId);
}

function isCellAlreadyOpened(state, materialId, x, y) {
  if (!getMaterial(materialId) || !Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) return false;
  return Boolean(state?.openedByMaterial?.[materialId]?.[x + "," + y]);
}

function shouldIgnoreRevealClick({
  isActiveGM, privateGridVisible, brushMode, publicState,
  materialId, x, y, indices = null
}) {
  // A full private grid is already revealed to its GM. Only the brush may edit it.
  if (isActiveGM && (privateGridVisible || brushMode)) return true;
  const opened = publicState?.openedByMaterial?.[materialId] ?? {};
  if (Array.isArray(indices)) {
    const normalized = normalizeProgressIndices(indices);
    return normalized.length > 0 && normalized.every(index =>
      Boolean(opened[(index % GRID_SIZE) + "," + Math.floor(index / GRID_SIZE)])
    );
  }
  return isCellAlreadyOpened(publicState, materialId, x, y);
}

function countOpenedCells(state) {
  return MATERIALS.reduce((sum, material) =>
    sum + Object.keys(state?.openedByMaterial?.[material.id] ?? {}).length, 0);
}
function buildPublicStateAfterSeedChange(rawState, resetOpened) {
  const state = sanitizePublicState(rawState);
  if (!resetOpened) return state;
  state.openedByMaterial = Object.fromEntries(MATERIALS.map(material => [material.id, {}]));
  state.revision += 1;
  return state;
}

function buildPublicStateAfterMaterialSeedChange(rawState, materialId, resetOpened) {
  const state = sanitizePublicState(rawState);
  if (!resetOpened || !getMaterial(materialId)) return state;
  const opened = state.openedByMaterial[materialId];
  if (!Object.keys(opened).length) return state;
  state.openedByMaterial[materialId] = {};
  state.revision += 1;
  return state;
}

function getCellFromPrivateMap(privateMap, materialId, x, y, colorResolver = null, paletteOverride = null) {
  if (!privateMap || !getMaterial(materialId) || !Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) return null;
  const key = x + "," + y;
  const palette = Array.isArray(paletteOverride) ? paletteOverride : getMaterialPalette(privateMap, materialId);
  const override = privateMap.overridesByMaterial?.[materialId]?.[key];
  if (override) {
    const cell = normalizeCell(override, materialId, x, y, palette.length);
    if (cell && Number.isInteger(cell.colorIndex)) {
      cell.color = palette[cell.colorIndex];
      cell.colorName = getMaterialColorName(privateMap, materialId, cell.colorIndex);
    }
    return cell;
  }
  const cell = generateCell(
    getMaterialSeed(privateMap, materialId), materialId, x, y,
    { ...getMaterialGeneration(privateMap, materialId), palette }, colorResolver
  );
  if (cell && Number.isInteger(cell.colorIndex)) {
    cell.colorName = getMaterialColorName(privateMap, materialId, cell.colorIndex);
  }
  return cell;
}

function buildPrivateGridSnapshot(privateMap, materialId) {
  const material = getMaterial(materialId);
  if (!privateMap || !material) return {};
  const palette = getMaterialPalette(privateMap, materialId);
  const settings = { ...getMaterialGeneration(privateMap, materialId), palette };
  const materialSeed = getMaterialSeed(privateMap, materialId);
  const resolver = createPatchColorResolver(materialSeed, materialId, settings);
  const overrides = privateMap.overridesByMaterial?.[materialId] ?? {};
  const cells = {};
  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      const key = x + "," + y;
      const override = overrides[key];
      let cell;
      if (override) {
        cell = normalizeCell(override, materialId, x, y, palette.length);
        if (cell && Number.isInteger(cell.colorIndex)) {
          cell.color = palette[cell.colorIndex];
          cell.colorName = getMaterialColorName(privateMap, materialId, cell.colorIndex);
        }
      } else {
        cell = generateCell(materialSeed, materialId, x, y, settings, resolver);
        if (cell && Number.isInteger(cell.colorIndex)) {
          cell.colorName = getMaterialColorName(privateMap, materialId, cell.colorIndex);
        }
      }
      if (cell) cells[key] = cell;
    }
  }
  return cells;
}

function applyBrushStamp(privateMap, materialId, centerX, centerY, brushSize, colorIndex, colorResolver = null, paletteOverride = null) {
  const material = getMaterial(materialId);
  if (!privateMap || !material || !Number.isInteger(centerX) || !Number.isInteger(centerY)) return privateMap;
  const size = clampNumber(brushSize, 1, 1, 15, 1);
  const palette = Array.isArray(paletteOverride) ? paletteOverride : getMaterialPalette(privateMap, materialId);
  const resolver = colorResolver || createPatchColorResolver(getMaterialSeed(privateMap, materialId), materialId, { ...getMaterialGeneration(privateMap, materialId), palette });
  const selectedIndex = Math.round(clampNumber(colorIndex, 0, 0, palette.length - 1, 1));
  const nextMap = {
    ...privateMap,
    overridesByMaterial: {
      ...privateMap.overridesByMaterial,
      [materialId]: { ...(privateMap.overridesByMaterial?.[materialId] ?? {}) }
    }
  };
  const start = -Math.floor((size - 1) / 2);
  for (let dy = 0; dy < size; dy++) {
    for (let dx = 0; dx < size; dx++) {
      const x = centerX + start + dx;
      const y = centerY + start + dy;
      if (x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) continue;
      const previous = getCellFromPrivateMap(privateMap, materialId, x, y, resolver, palette);
      if (!previous) continue;
      const key = x + "," + y;
      nextMap.overridesByMaterial[materialId][key] = {
        ...previous,
        color: palette[selectedIndex],
        colorIndex: selectedIndex,
        manual: true
      };
    }
  }
  return nextMap;
}
function getActiveGM() {
  const direct = game.users?.activeGM;
  if (direct?.active && direct.isGM && !direct.isBanned) return direct;
  const users = game.users?.contents
    ? Array.from(game.users.contents)
    : game.users ? Array.from(game.users) : [];
  return users.find(user => user?.isGM && user.active && !user.isBanned) ?? null;
}
function isCurrentAuthority() {
  const activeGM = getActiveGM();
  return Boolean(game.user?.isGM && game.user?.isActiveGM && activeGM?.id === game.user.id);
}
function assertCurrentAuthority() {
  if (!isCurrentAuthority()) throw new Error("Запрос должен обрабатывать текущий активный GM.");
}
function resolveQuerySender(queryOptions, querySender) {
  // Foundry v14.352+ supplies the authenticated User-query sender to the
  // receiving handler. Accept both User-instance and ID forms.
  const candidates = [
    querySender, queryOptions?.sender, queryOptions?.user, queryOptions?.senderUser,
    queryOptions?.senderId, queryOptions?.userId
  ];
  for (const candidate of candidates) {
    const id = typeof candidate === "string" ? candidate : candidate?.id;
    if (typeof id === "string" && id.length) {
      const user = game.users?.get(id);
      if (user) return user;
    }
  }
  return null;
}
function assertValidRequester(user) {
  if (!user || !user.active || user.isBanned) {
    throw new Error("Не удалось подтвердить активного пользователя Foundry.");
  }
  return user;
}
function getWorldUsers() {
  return game.users?.contents
    ? Array.from(game.users.contents)
    : game.users ? Array.from(game.users) : [];
}
function getWorldUserIds() {
  return getWorldUsers().filter(user => user && !user.isBanned).map(user => user.id).filter(Boolean);
}
function getProgressScopeUserIds(scope) {
  const users = getWorldUsers().filter(user => user && !user.isBanned);
  const selected = scope === "all"
    ? users
    : users.filter(user => user.isGM);
  return [...new Set(selected.map(user => normalizeUserId(user.id)).filter(Boolean))];
}

function normalizeToolPattern(rawPattern) {
  const points = [];
  const seen = new Set();
  const input = Array.isArray(rawPattern) ? rawPattern : DEFAULT_FORGE_TOOL.pattern;
  for (const raw of input) {
    let x, y;
    if (Array.isArray(raw)) [x, y] = raw;
    else if (isPlainObject(raw)) { x = raw.x; y = raw.y; }
    else continue;
    x = Number(x); y = Number(y);
    if (!Number.isInteger(x) || !Number.isInteger(y) ||
        Math.abs(x) > TOOL_PATTERN_RADIUS || Math.abs(y) > TOOL_PATTERN_RADIUS) continue;
    const key = x + "," + y;
    if (seen.has(key)) continue;
    seen.add(key);
    points.push([x, y]);
    if (points.length >= (TOOL_PATTERN_RADIUS * 2 + 1) ** 2) break;
  }
  if (!seen.has("0,0")) points.unshift([0, 0]);
  return points.slice(0, (TOOL_PATTERN_RADIUS * 2 + 1) ** 2);
}

function normalizeForgeTools(rawTools) {
  const input = Array.isArray(rawTools) ? rawTools : [];
  const tools = [ { ...DEFAULT_FORGE_TOOL, pattern: normalizeToolPattern(DEFAULT_FORGE_TOOL.pattern) } ];
  const ids = new Set([DEFAULT_FORGE_TOOL.id]);
  for (const raw of input) {
    if (!isPlainObject(raw) || tools.length >= MAX_CUSTOM_TOOLS + 1) continue;
    const id = String(raw.id ?? "").trim().slice(0, 64);
    const name = String(raw.name ?? "").replace(/\s+/g, " ").trim().slice(0, 64);
    if (!id || id === DEFAULT_FORGE_TOOL.id || ids.has(id) || !name) continue;
    ids.add(id);
    tools.push({
      id, name,
      description: String(raw.description ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
      builtin: false,
      pattern: normalizeToolPattern(raw.pattern),
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0
    });
  }
  return tools;
}

function normalizeForgeStats(rawStats) {
  const raw = isPlainObject(rawStats) ? rawStats : {};
  const count = value => Math.max(0, Math.min(1_000_000_000,
    Math.floor(Number.isFinite(Number(value)) ? Number(value) : 0)));
  const normalizeCounts = (source, allowedKeys) => {
    const result = {};
    if (!isPlainObject(source)) return result;
    for (const key of allowedKeys) {
      const value = count(source[key]);
      if (value) result[key] = value;
    }
    return result;
  };
  const qualityKeys = ["ordinary", "good", "excellent", "masterwork", "legendary"];
  const normalizeDynamicCounts = source => {
    const result = {};
    if (!isPlainObject(source)) return result;
    for (const [key, value] of Object.entries(source).slice(0, MAX_CUSTOM_TOOLS + 1)) {
      if (!/^[a-z0-9_-]{1,64}$/i.test(key)) continue;
      const normalized = count(value);
      if (normalized) result[key] = normalized;
    }
    return result;
  };
  const totalCrafts = count(raw.totalCrafts);
  const successes = Math.min(totalCrafts, count(raw.successes));
  const failures = Math.min(totalCrafts - successes, count(raw.failures));
  const recent = Array.isArray(raw.recentEvents) ? raw.recentEvents.slice(-MAX_CRAFTING_HISTORY).map(event => ({
    id: String(event?.id ?? "").slice(0, 80),
    at: String(event?.at ?? "").slice(0, 40),
    materialId: getMaterial(event?.materialId)?.id || "",
    itemType: isValidItemType(event?.itemType) ? event.itemType : "",
    outcome: event?.outcome === "success" ? "success" : "failure",
    quality: qualityKeys.includes(event?.quality) ? event.quality : "",
    toolId: String(event?.toolId ?? "").slice(0, 64),
    toolName: String(event?.toolName ?? "").replace(/\s+/g, " ").trim().slice(0, 64),
    durationMs: count(event?.durationMs)
  })) : [];
  return {
    totalCrafts,
    successes,
    failures,
    byMaterial: normalizeCounts(raw.byMaterial, MATERIALS.map(item => item.id)),
    byItem: normalizeCounts(raw.byItem, ITEMS.map(item => item.id)),
    byQuality: normalizeCounts(raw.byQuality, qualityKeys),
    byTool: normalizeDynamicCounts(raw.byTool),
    totalDurationMs: count(raw.totalDurationMs),
    lastCraftAt: typeof raw.lastCraftAt === "string" ? raw.lastCraftAt.slice(0, 40) : "",
    recentEvents: recent
  };
}

function normalizeForgeCraftingData(rawData) {
  const raw = isPlainObject(rawData) ? rawData : {};
  const profiles = {};
  if (isPlainObject(raw.profiles)) {
    for (const [rawId, rawProfile] of Object.entries(raw.profiles)) {
      const userId = normalizeUserId(rawId);
      if (!userId || !isPlainObject(rawProfile)) continue;
      profiles[userId] = {
        mastery: Math.round(clampNumber(rawProfile.mastery, 1, 1, 10, 1)),
        toolId: String(rawProfile.toolId ?? DEFAULT_FORGE_TOOL.id).slice(0, 64),
        stats: normalizeForgeStats(rawProfile.stats)
      };
    }
  }
  const tools = normalizeForgeTools(raw.tools);
  const toolIds = new Set(tools.map(tool => tool.id));
  for (const profile of Object.values(profiles)) {
    if (!toolIds.has(profile.toolId)) profile.toolId = DEFAULT_FORGE_TOOL.id;
  }
  return { schemaVersion: 1, tools, profiles };
}

function getForgeCraftingProfile(rawData, userId) {
  const data = normalizeForgeCraftingData(rawData);
  const id = normalizeUserId(userId);
  if (!id) return { mastery: 1, toolId: DEFAULT_FORGE_TOOL.id, stats: normalizeForgeStats(null) };
  return data.profiles[id] ?? {
    mastery: 1, toolId: DEFAULT_FORGE_TOOL.id, stats: normalizeForgeStats(null)
  };
}

function scaleForgeToolPattern(rawPattern, mastery = 1) {
  const points = normalizeToolPattern(rawPattern);
  const level = Math.round(clampNumber(mastery, 1, 1, 10, 1));
  const scale = 1 + (level - 1) * 0.22;
  const output = new Set();
  const masterySpread = Math.floor((level - 1) / 4);
  for (const [x, y] of points) {
    const cx = Math.round(x * scale), cy = Math.round(y * scale);
    // Skill expands the footprint around every active mask cell while preserving
    // the selected tool's geometry and symmetry.
    for (let dy = -masterySpread; dy <= masterySpread; dy++) {
      for (let dx = -masterySpread; dx <= masterySpread; dx++) output.add((cx + dx) + "," + (cy + dy));
    }
  }
  output.add("0,0");
  return [...output].map(key => key.split(",").map(Number))
    .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

function buildPlayerRevealIndices(rawCraftingData, userId, centerX, centerY) {
  if (!Number.isInteger(centerX) || !Number.isInteger(centerY) ||
      centerX < 0 || centerY < 0 || centerX >= GRID_SIZE || centerY >= GRID_SIZE) {
    throw new Error("Координаты воздействия инструмента находятся вне сетки.");
  }
  const data = normalizeForgeCraftingData(rawCraftingData);
  const profile = getForgeCraftingProfile(data, userId);
  const tool = data.tools.find(entry => entry.id === profile.toolId) || data.tools[0];
  const footprint = scaleForgeToolPattern(tool.pattern, profile.mastery);
  const indices = new Set();
  for (const [dx, dy] of footprint) {
    const x = centerX + dx, y = centerY + dy;
    if (x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) continue;
    indices.add(y * GRID_SIZE + x);
  }
  indices.add(centerY * GRID_SIZE + centerX);
  return {
    indices: [...indices].sort((a, b) => a - b),
    toolId: tool.id,
    toolName: tool.name,
    mastery: profile.mastery,
    footprintSize: footprint.length
  };
}

function buildForgeCraftingEvent(rawData, userId, rawEvent, now = new Date().toISOString()) {
  const id = normalizeUserId(userId);
  if (!id || !isPlainObject(rawEvent)) throw new Error("Некорректный профиль или событие ковки.");
  const data = normalizeForgeCraftingData(rawData);
  const profile = data.profiles[id] ?? {
    mastery: 1, toolId: DEFAULT_FORGE_TOOL.id, stats: normalizeForgeStats(null)
  };
  const stats = normalizeForgeStats(profile.stats);
  const materialId = getMaterial(rawEvent.materialId)?.id || "";
  const itemType = isValidItemType(rawEvent.itemType) ? rawEvent.itemType : "";
  if (!materialId || !itemType) throw new Error("Для статистики ковки нужны корректные материал и изделие.");
  if (!["success", "failure"].includes(rawEvent.outcome)) {
    throw new Error("Результат ковки должен быть success или failure.");
  }
  const outcome = rawEvent.outcome;
  const qualityKeys = ["ordinary", "good", "excellent", "masterwork", "legendary"];
  const quality = qualityKeys.includes(rawEvent.quality) ? rawEvent.quality : "";
  const durationMs = Math.max(0, Math.min(86_400_000, Math.floor(Number(rawEvent.durationMs) || 0)));
  const tools = data.tools;
  const tool = tools.find(entry => entry.id === rawEvent.toolId) ||
    tools.find(entry => entry.id === profile.toolId) || tools[0];
  const toolId = tool?.id || DEFAULT_FORGE_TOOL.id;
  const event = {
    id: String(rawEvent.id ?? "craft-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8)).slice(0, 80),
    at: String(now).slice(0, 40),
    materialId, itemType, outcome, quality, toolId,
    toolName: tool?.name || DEFAULT_FORGE_TOOL.name,
    durationMs
  };
  if (stats.recentEvents.some(previous => previous.id === event.id)) {
    return { data, event, duplicate: true };
  }
  stats.totalCrafts += 1;
  if (outcome === "success") stats.successes += 1;
  else stats.failures += 1;
  stats.byMaterial[materialId] = (stats.byMaterial[materialId] || 0) + 1;
  stats.byItem[itemType] = (stats.byItem[itemType] || 0) + 1;
  if (quality) stats.byQuality[quality] = (stats.byQuality[quality] || 0) + 1;
  stats.byTool[toolId] = (stats.byTool[toolId] || 0) + 1;
  stats.totalDurationMs += durationMs;
  stats.lastCraftAt = event.at;
  stats.recentEvents.push(event);
  stats.recentEvents = stats.recentEvents.slice(-MAX_CRAFTING_HISTORY);
  data.profiles[id] = { ...profile, stats };
  return { data: normalizeForgeCraftingData(data), event, duplicate: false };
}

function getForgeCraftingData() {
  try { return normalizeForgeCraftingData(game.settings.get(MODULE_ID, CRAFTING_DATA_KEY)); }
  catch (_) { return normalizeForgeCraftingData(null); }
}

function enqueueCraftingOperation(operation) {
  const task = craftingQueue.then(operation);
  craftingQueue = task.catch(error => {
    console.warn("[Fantasy Forge] Crafting operation rejected.", error);
  });
  return task;
}

async function persistForgeCraftingEvent(userId, event) {
  assertCurrentAuthority();
  return enqueueCraftingOperation(async () => {
    assertCurrentAuthority();
    const target = game.users?.get(normalizeUserId(userId));
    if (!target || target.isBanned) throw new Error("Профиль кузнеца недоступен.");
    const result = buildForgeCraftingEvent(getForgeCraftingData(), target.id, event);
    if (result.duplicate) {
      recordForgeDiagnostic("crafting_event_duplicate_ignored", {
        userId: target.id, eventId: result.event.id
      }, "WARN");
      return getForgeCraftingProfile(result.data, target.id);
    }
    await game.settings.set(MODULE_ID, CRAFTING_DATA_KEY, result.data);
    recordForgeDiagnostic("crafting_event_recorded", {
      userId: target.id, eventId: result.event.id, materialId: result.event.materialId,
      itemType: result.event.itemType, outcome: result.event.outcome, toolId: result.event.toolId
    });
    for (const app of Object.values(ui.windows ?? {})) {
      if (app instanceof ForgePlayerProfileApp && app.userId === target.id) app.render({ force: true });
    }
    return getForgeCraftingProfile(result.data, target.id);
  });
}

async function recordForgeCraftingEvent(event) {
  const payload = isPlainObject(event) ? { ...event } : {};
  if (isCurrentAuthority()) return persistForgeCraftingEvent(game.user.id, payload);
  const gm = getActiveGM();
  if (!gm?.active || typeof gm.query !== "function") throw new Error("Нет активного GM для сохранения статистики ковки.");
  return gm.query(QUERY_CRAFT_EVENT, payload, { timeout: 15000 });
}

async function updateForgeCraftingProfile(userId, changes) {
  assertCurrentAuthority();
  return enqueueCraftingOperation(async () => {
    assertCurrentAuthority();
    const id = normalizeUserId(userId);
    const user = game.users?.get(id);
    if (!user || user.isBanned || !isPlainObject(changes)) throw new Error("Невозможно изменить профиль кузнеца.");
    const data = getForgeCraftingData();
    const previous = getForgeCraftingProfile(data, id);
    const next = {
      ...previous,
      mastery: Math.round(clampNumber(changes.mastery, previous.mastery, 1, 10, 1)),
      toolId: data.tools.some(tool => tool.id === changes.toolId) ? changes.toolId : previous.toolId
    };
    data.profiles[id] = next;
    await game.settings.set(MODULE_ID, CRAFTING_DATA_KEY, normalizeForgeCraftingData(data));
    recordForgeDiagnostic("crafting_profile_updated", { userId: id, mastery: next.mastery, toolId: next.toolId });
    for (const app of Object.values(ui.windows ?? {})) {
      if (app instanceof ForgePlayerProfileApp && app.userId === id) app.render({ force: true });
    }
    return next;
  });
}
function getStoredPublicState(userId = game.user?.id, privateMap = privateGridCache) {
  return buildUserProgressView(privateMap, userId);
}
async function persistPrivateMap(nextMap) {
  assertCurrentAuthority();
  if (!nextMap || !Number.isSafeInteger(nextMap.progressRevision) || nextMap.progressRevision < 0) {
    throw new Error("Некорректная ревизия приватной карты.");
  }
  // A world-scoped marker lets a replacement active GM detect that their
  // client-local private map is missing. Write it first and fail closed.
  await game.settings.set(MODULE_ID, STATE_KEY, {
    schemaVersion: 3,
    revision: nextMap.progressRevision,
    hasPrivateMap: true
  });
  await game.settings.set(MODULE_ID, MAP_KEY, nextMap);
  privateGridCache = nextMap;
  return nextMap;
}

async function ensurePrivateGrid() {
  assertCurrentAuthority();
  if (privateGridCache?.seed && privateGridCache.progressSchemaVersion >= 1) return privateGridCache;
  if (privateGridPromise) return privateGridPromise;

  privateGridPromise = (async () => {
    const rawMap = game.settings.get(MODULE_ID, MAP_KEY);
    const savedSeed = normalizeSeed(game.settings.get(MODULE_ID, SEED_KEY));
    const mapSeed = normalizeSeed(rawMap?.seed);
    const legacyWorldState = game.settings.get(MODULE_ID, STATE_KEY);
    const legacyPublic = sanitizePublicState(legacyWorldState);
    const legacyHasReveals = countOpenedCells(legacyPublic) > 0;
    const privateHasProgress = Object.keys(normalizeProgressByUser(rawMap?.progressByUser)).length > 0;
    const sharedProgressMarker = Number(legacyWorldState?.revision) > 0 || legacyWorldState?.hasPrivateMap === true;

    // Never invent a replacement hidden grid when prior discoveries or player
    // progress exist but the current GM client has lost its private map seed.
    // The compact world revision marker survives the switch to private profiles.
    if (!mapSeed && !savedSeed && (legacyHasReveals || privateHasProgress || sharedProgressMarker)) {
      throw new Error(
        "Приватная карта кузницы не найдена на этом клиенте GM. " +
        "Скрытая сетка и прогресс игроков не будут пересозданы автоматически."
      );
    }

    const seed = mapSeed || savedSeed || normalizeSeed(makeSeed());
    let migrated = normalizePrivateMap(rawMap, seed);
    migrated = migrateLegacySharedProgress(migrated, legacyWorldState, getWorldUserIds());
    if (savedSeed !== seed) await game.settings.set(MODULE_ID, SEED_KEY, seed);

    // The old world-scoped setting contained the formerly shared discoveries.
    // Persist the handover marker before the client-local data so a failure
    // cannot make another GM believe that no private map has ever existed.
    const compactWorldState = {
      schemaVersion: 3,
      revision: migrated.progressRevision,
      hasPrivateMap: true
    };
    const worldStateChanged = JSON.stringify(legacyWorldState ?? {}) !== JSON.stringify(compactWorldState);
    const privateMapChanged = JSON.stringify(rawMap ?? {}) !== JSON.stringify(migrated);
    if (worldStateChanged) await game.settings.set(MODULE_ID, STATE_KEY, compactWorldState);
    if (privateMapChanged) await game.settings.set(MODULE_ID, MAP_KEY, migrated);
    privateGridCache = migrated;
    return privateGridCache;
  })();

  try { return await privateGridPromise; }
  finally { privateGridPromise = null; }
}
async function requestPublicStateFromGM() {
  const gm = getActiveGM();
  if (!gm) throw new Error("Нет подключённого активного GM.");
  const startedAt = Date.now();
  const currentApp = findOpenForgeApp();
  recordForgeDiagnostic("grid_sync_request_started", {
    activeGMId: gm.id,
    materialId: getMaterial(currentApp?._material ||
      currentApp?.element?.querySelector?.("#forge-material-select")?.value)?.id || null,
    localUserId: game.user?.id || null
  });
  try {
    const state = sanitizePublicState(await gm.query(QUERY_STATE, {}, { timeout: 10000 }));
    recordForgeDiagnostic("grid_sync_request_completed", {
      activeGMId: gm.id, elapsedMs: Date.now() - startedAt,
      revision: state.revision, userId: state.userId,
      openedCellsByMaterial: Object.fromEntries(MATERIALS.map(material =>
        [material.id, Object.keys(state.openedByMaterial?.[material.id] ?? {}).length]))
    });
    return state;
  } catch (error) {
    recordForgeDiagnostic("grid_sync_request_failed", {
      activeGMId: gm.id, elapsedMs: Date.now() - startedAt,
      message: error?.message || String(error)
    }, "ERROR");
    throw error;
  }
}
async function refreshPublicState() {
  if (isCurrentAuthority()) {
    const map = await ensurePrivateGrid();
    const app = Object.values(ui.windows ?? {}).find(isForgeGridApplication);
    const viewedUserId = app?._viewUserId || game.user.id;
    const state = getStoredPublicState(viewedUserId, map);
    ForgeGridApp.updateSharedState(state);
    return state;
  }

  // Do not lose invalidations that arrive while a query is in flight. They
  // request one more read after the current response has been applied.
  if (publicRefreshPromise) {
    publicRefreshQueued = true;
    return publicRefreshPromise;
  }

  publicRefreshPromise = (async () => {
    let state = null;
    do {
      publicRefreshQueued = false;
      state = await requestPublicStateFromGM();
      ForgeGridApp.updateSharedState(state);
      publicRefreshNeedsRetry = false;
    } while (publicRefreshQueued);
    return state;
  })();

  try {
    return await publicRefreshPromise;
  } catch (error) {
    publicRefreshNeedsRetry = true;
    throw error;
  } finally {
    publicRefreshPromise = null;
    // Cover a notification that was queued at the edge of promise completion.
    if (publicRefreshQueued) {
      publicRefreshQueued = false;
      schedulePublicStateRefresh();
    }
  }
}
function schedulePublicStateRefresh() {
  if (publicRefreshTimer) return;
  publicRefreshTimer = window.setTimeout(async () => {
    publicRefreshTimer = null;
    try { await refreshPublicState(); }
    catch (error) {
      // A client may open the forge before the GM finishes connecting. Keep
      // the last rendered state and let _watchActiveGM retry without UI spam.
      console.debug("[Fantasy Forge] Shared-state refresh deferred.", error);
    }
  }, 120);
}

function broadcastGridChanged() {
  // Socket carries only an invalidation notice; every client asks the active GM
  // for its own profile, never for the complete set of users' discoveries.
  recordForgeDiagnostic("grid_invalidation_broadcast", {
    revision: privateGridCache?.progressRevision ?? null
  });
  game.socket?.emit(SOCKET, { type: "grid-updated" });
}

async function updateUserProgressNow(payload, requester) {
  assertCurrentAuthority();
  const user = assertValidRequester(requester);
  if (!isPlainObject(payload)) throw new Error("Некорректный запрос прогресса игрока.");

  const x = Number(payload.x), y = Number(payload.y);
  const materialId = getMaterial(payload.material)?.id;
  const action = payload.action === "close" ? "close" : "open";
  if (!materialId || !Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) {
    throw new Error("Координаты клетки или материал недопустимы.");
  }
  if (!user.isGM && action !== "open") throw new Error("Игрок может только открывать клетки своего прогресса.");

  const privateMap = await ensurePrivateGrid();
  const index = y * GRID_SIZE + x;
  const playerFootprint = user.isGM
    ? { indices: [index], toolId: "", toolName: "", mastery: 1, footprintSize: 1 }
    : buildPlayerRevealIndices(getForgeCraftingData(), user.id, x, y);
  const requestedIndices = playerFootprint.indices;
  const configuredScope = game.settings.get(MODULE_ID, GM_OPEN_SCOPE_KEY) === "all" ? "all" : "selected";
  const scope = user.isGM
    ? (payload.scope === "all" || payload.scope === "selected" ? payload.scope : configuredScope)
    : "self";
  const selectedTargetId = user.isGM
    ? (normalizeUserId(payload.targetUserId) || user.id)
    : user.id;
  const selectedTarget = game.users?.get(selectedTargetId);
  if (!selectedTarget || selectedTarget.isBanned) {
    throw new Error("Выбранный профиль недоступен. Проверь список пользователей мира.");
  }
  const targetUserIds = user.isGM && scope === "all"
    ? getProgressScopeUserIds("all")
    : [selectedTargetId];
  if (!targetUserIds.length) throw new Error("Не найдены профили для выбранного режима открытия.");

  const viewUserId = selectedTargetId;
  const previousCellCount = countUserProgressCells(privateMap, viewUserId, materialId);
  const result = setProgressForUsers(privateMap, targetUserIds, materialId, requestedIndices, action);
  if (!result.changed) return buildUserProgressView(privateMap, viewUserId);

  await persistPrivateMap(result.map);
  const updatedCellCount = countUserProgressCells(privateGridCache, viewUserId, materialId);
  const addedCells = Math.max(0, updatedCellCount - previousCellCount);
  const view = buildUserProgressView(privateGridCache, viewUserId);
  if (user.isGM) ForgeGridApp.gmViewUserId = viewUserId;
  ForgeGridApp.updateSharedState(view);
  broadcastGridChanged();

  console.debug(
    "[Fantasy Forge] Cell " + action + ": " + materialId + " (" + x + ", " + y +
    "); requester=" + user.id + "; target=" + viewUserId +
    "; scope=" + scope + "; cells=" + requestedIndices.length +
    "; targets=" + targetUserIds.length + "; revision=" + privateGridCache.progressRevision
  );
  recordForgeDiagnostic("progress_cell_changed", {
    requesterId: user.id, targetUserId: viewUserId, scope, materialId, action,
    x, y, requestedCellCount: requestedIndices.length, addedCells,
    toolId: playerFootprint.toolId, mastery: playerFootprint.mastery,
    targetProfiles: targetUserIds.length
  });
  return view;
}
function enqueueProgressOperation(operation) {
  const task = revealQueue.then(operation);
  revealQueue = task.catch(error => {
    console.warn("[Fantasy Forge] Progress operation rejected.", error);
  });
  return task;
}
function enqueueReveal(payload, requester) {
  return enqueueProgressOperation(() => updateUserProgressNow({ ...payload, action: "open" }, requester));
}
function enqueueProgressCellChange(payload, requester) {
  return enqueueProgressOperation(() => updateUserProgressNow(payload, requester));
}
async function saveUserProgressCells(targetUserId, materialId, indices, action = "open", scope = "selected") {
  assertCurrentAuthority();
  const target = game.users?.get(normalizeUserId(targetUserId));
  if (!target || target.isBanned) throw new Error("Выбранный профиль недоступен.");
  const targetUserIds = scope === "all"
    ? getProgressScopeUserIds("all")
    : [target.id];
  if (!targetUserIds.length) throw new Error("Не найдены профили для изменения прогресса.");
  const privateMap = await ensurePrivateGrid();
  const result = setProgressForUsers(privateMap, targetUserIds, materialId, indices, action);
  if (!result.changed) return buildUserProgressView(privateMap, target.id);
  await persistPrivateMap(result.map);
  recordForgeDiagnostic("progress_brush_saved", {
    scope: scope === "all" ? "all" : "selected",
    targetUserId: target.id, materialId, action,
    cells: normalizeProgressIndices(indices).length,
    targetProfiles: targetUserIds.length
  });
  ForgeGridApp.gmViewUserId = target.id;
  const view = buildUserProgressView(privateGridCache, target.id);
  ForgeGridApp.updateSharedState(view);
  broadcastGridChanged();
  return view;
}
async function copyUserProgressAndSave(sourceUserId, targetUserId, materialId = null, mode = "replace") {
  assertCurrentAuthority();
  const source = game.users?.get(normalizeUserId(sourceUserId));
  const target = game.users?.get(normalizeUserId(targetUserId));
  if (!source || !target || source.isBanned || target.isBanned) {
    throw new Error("Исходный или целевой профиль недоступен.");
  }
  if (source.id === target.id) throw new Error("Выбери двух разных пользователей для переноса.");
  if (materialId !== null && !getMaterial(materialId)) throw new Error("Выбери корректную сетку для переноса.");
  if (!["replace", "add"].includes(mode)) throw new Error("Выбери корректный способ переноса прогресса.");

  const privateMap = await ensurePrivateGrid();
  const result = copyUserProgress(privateMap, source.id, target.id, materialId, mode);
  if (result.changed) {
    await persistPrivateMap(result.map);
    broadcastGridChanged();
    recordForgeDiagnostic("progress_transferred", {
      sourceUserId: source.id, targetUserId: target.id,
      materials: result.copiedMaterials, allMaterials: materialId === null,
      mode, addedCells: result.addedCells
    });
  } else {
    recordForgeDiagnostic("progress_transfer_noop", {
      sourceUserId: source.id, targetUserId: target.id,
      materialId: materialId || "all", mode
    });
  }
  const view = buildUserProgressView(result.changed ? privateGridCache : privateMap, target.id);
  ForgeGridApp.updateSharedState(view);
  return {
    view, changed: result.changed, copiedMaterials: result.copiedMaterials,
    mode, addedCells: result.addedCells
  };
}

function registerQueries() {
  if (CONFIG.queries[QUERY_STATE] || CONFIG.queries[QUERY_REVEAL] ||
      CONFIG.queries[QUERY_DIAGNOSTICS] || CONFIG.queries[QUERY_CRAFT_EVENT]) {
    console.error("[Fantasy Forge] Query name already registered; refusing to overwrite.");
    return;
  }
  CONFIG.queries[QUERY_STATE] = async (_payload, queryOptions, querySender) => {
    assertCurrentAuthority();
    const requester = assertValidRequester(resolveQuerySender(queryOptions, querySender));
    const privateMap = await ensurePrivateGrid();
    return buildUserProgressView(privateMap, requester.id);
  };
  CONFIG.queries[QUERY_REVEAL] = async (payload, queryOptions, querySender) => {
    assertCurrentAuthority();
    const requester = assertValidRequester(resolveQuerySender(queryOptions, querySender));
    return enqueueReveal(payload, requester);
  };
  CONFIG.queries[QUERY_DIAGNOSTICS] = async (_payload, queryOptions, querySender) => {
    const requester = assertValidRequester(resolveQuerySender(queryOptions, querySender));
    if (!requester.isGM) throw new Error("Диагностические логи клиентов доступны только GM.");
    return buildDiagnosticsBundle(null, { maxEntries: DIAGNOSTICS_REMOTE_MAX_ENTRIES });
  };
  CONFIG.queries[QUERY_CRAFT_EVENT] = async (payload, queryOptions, querySender) => {
    assertCurrentAuthority();
    const requester = assertValidRequester(resolveQuerySender(queryOptions, querySender));
    return persistForgeCraftingEvent(requester.id, payload);
  };
}

Hooks.once("init", () => {
  game.settings.register(MODULE_ID, STATE_KEY, {
    name: "Публичные раскрытые клетки", scope: "world", config: false,
    type: Object, default: { schemaVersion: 3, revision: 0 }
  });
  game.settings.register(MODULE_ID, GM_OPEN_SCOPE_KEY, {
    name: "Область действий GM", scope: "world", config: false,
    type: String, default: "selected"
  });
  game.settings.register(MODULE_ID, UI_THEME_KEY, {
    name: "Цветовая тема Fantasy Forge", scope: "client", config: false,
    type: String, default: "forge"
  });
  game.settings.register(MODULE_ID, UI_CAMERA_KEY, {
    name: "Положение камеры Fantasy Forge", scope: "client", config: false,
    type: Object, default: { zoom: 1, ox: 0, oy: 0 }
  });
  game.settings.register(MODULE_ID, SEED_KEY, {
    name: "Секретный seed (GM)", scope: "client", config: false, type: String, default: ""
  });
  game.settings.register(MODULE_ID, PATTERN_LIBRARY_KEY, {
    name: "Библиотека паттернов GM", scope: "client", config: false,
    type: Array, default: []
  });
  game.settings.register(MODULE_ID, CRAFTING_DATA_KEY, {
    name: "Профили кузнецов и инструменты", scope: "world", config: false,
    type: Object, default: { schemaVersion: 1, tools: [], profiles: {} }
  });
  game.settings.register(MODULE_ID, MAP_KEY, {
    name: "Приватная карта GM", scope: "client", config: false, type: Object,
    default: { schemaVersion: PRIVATE_SCHEMA_VERSION, seed: "", overridesByMaterial: {}, progressSchemaVersion: 0, progressByUser: {} }
  });
  game.settings.registerMenu(MODULE_ID, "openForge", {
    name: "Кузница", label: "Открыть кузницу",
    hint: "Общая исследуемая сетка материала", icon: "fas fa-hammer",
    type: ForgeGridApp, restricted: false
  });
  registerQueries();
});

Hooks.once("ready", async () => {
  bindGridSocket();
  if (isCurrentAuthority()) {
    try { await ensurePrivateGrid(); }
    catch (error) {
      console.error("[Fantasy Forge] Private grid initialization failed.", error);
      notifyPrivateGridError(error);
    }
  }
  Hooks.on("updateUser", (_user, changes) => {
    if (Object.prototype.hasOwnProperty.call(changes ?? {}, "active")) {
      if (!isCurrentAuthority()) privateGridCache = null;
      schedulePublicStateRefresh();
    }
  });
});

function notifyPrivateGridError(error) {
  if (privateGridErrorNotified) return;
  privateGridErrorNotified = true;
  ui.notifications.error(error?.message ?? "Не удалось инициализировать приватную карту кузницы.", {
    permanent: true
  });
}
function bindGridSocket() {
  if (socketBound || !game.socket) return;
  socketBound = true;
  game.socket.on(SOCKET, message => {
    if (message?.type !== "grid-updated" || isCurrentAuthority()) return;
    recordForgeDiagnostic("grid_invalidation_received", {
      materialId: getMaterial(Object.values(ui.windows ?? {}).find(app =>
        app?.element?.querySelector?.("#forge-grid-canvas"))?._material)?.id || null,
      localRevision: ForgeGridApp?.sharedState?.revision ?? 0
    });
    schedulePublicStateRefresh();
  });
}


const DIAGNOSTICS_MAX_ENTRIES = 4000;
const DIAGNOSTICS_MAX_ENTRY_CHARS = 10000;
const DIAGNOSTICS_REMOTE_MAX_ENTRIES = 1200;
let diagnosticsExportInProgress = false;
const diagnosticsBuffer = [];
let diagnosticsCaptureInstalled = false;
const DIAGNOSTICS_CONSOLE_WRAPPER = Symbol.for(MODULE_ID + ".diagnostics.console-wrapper");

function redactDiagnosticString(value) {
  return String(value ?? "")
    .replace(/((?:seed|password|token|secret|authorization|api[_-]?key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .slice(0, DIAGNOSTICS_MAX_ENTRY_CHARS);
}
function serializeDiagnosticValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") return redactDiagnosticString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return String(value);
  if (typeof value === "function") return "[Function]";
  if (typeof value !== "object") return String(value);
  if (value instanceof Error) {
    return {
      name: redactDiagnosticString(value.name || "Error"),
      message: redactDiagnosticString(value.message || ""),
      stack: redactDiagnosticString(value.stack || "")
    };
  }
  if (depth >= 4) return "[Max depth]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 40).map(item => serializeDiagnosticValue(item, depth + 1, seen));
  }
  if (value instanceof Date) return value.toISOString();
  const output = {};
  const secretKey = /password|token|secret|authorization|api.?key|progressByUser|gmPrivateGrid|privateGridData|privateGridCache|privateMap|overridesByMaterial|seed/i;
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    if (count++ >= 60) { output.__truncated__ = true; break; }
    if (secretKey.test(key)) {
      output[key] = "[REDACTED]";
      continue;
    }
    output[key] = serializeDiagnosticValue(item, depth + 1, seen);
  }
  return output;
}
function pushDiagnosticEntry(level, source, args) {
  try {
    const data = (Array.isArray(args) ? args : [args])
      .map(value => serializeDiagnosticValue(value));
    let message = data.map(value => {
      if (typeof value === "string") return value;
      try { return JSON.stringify(value); }
      catch (_) { return String(value); }
    }).join(" ");
    message = redactDiagnosticString(message);
    const entry = {
      timestamp: new Date().toISOString(),
      level: String(level || "INFO").toUpperCase(),
      source: String(source || "unknown"),
      message,
      data
    };
    diagnosticsBuffer.push(entry);
    if (diagnosticsBuffer.length > DIAGNOSTICS_MAX_ENTRIES) {
      diagnosticsBuffer.splice(0, diagnosticsBuffer.length - DIAGNOSTICS_MAX_ENTRIES);
    }
  } catch (_) {
    // Diagnostic collection must never interfere with normal Foundry operation.
  }
}
function recordForgeDiagnostic(event, details = {}, level = "INFO") {
  pushDiagnosticEntry(level, "fantasy-forge", [{ event, ...details }]);
}
function installDiagnosticsCapture() {
  if (diagnosticsCaptureInstalled || !window?.addEventListener || typeof console !== "object") return false;
  diagnosticsCaptureInstalled = true;
  for (const level of ["debug", "info", "warn", "error", "log", "trace", "table", "dir"]) {
    const original = console[level];
    if (typeof original !== "function") continue;
    if (original[DIAGNOSTICS_CONSOLE_WRAPPER]) continue;
    try {
      const wrapped = function (...args) {
        pushDiagnosticEntry(level, "console." + level, args);
        return Reflect.apply(original, this, args);
      };
      Object.defineProperty(wrapped, DIAGNOSTICS_CONSOLE_WRAPPER, { value: true });
      console[level] = wrapped;
    } catch (_) {
      // Compose with the existing console implementation; never replace it on failure.
    }
  }
  window.addEventListener("error", event => {
    pushDiagnosticEntry("ERROR", "window.error", [{
      message: event?.message || "Uncaught window/resource error",
      filename: event?.filename || event?.target?.src || event?.target?.href || "",
      line: event?.lineno || 0,
      column: event?.colno || 0,
      target: event?.target?.tagName || "",
      error: event?.error || null
    }]);
  }, true);
  window.addEventListener("unhandledrejection", event => {
    pushDiagnosticEntry("ERROR", "window.unhandledrejection", [{
      reason: event?.reason || "Unhandled promise rejection"
    }]);
  });
  window.addEventListener("rejectionhandled", event => {
    pushDiagnosticEntry("WARN", "window.rejectionhandled", [{
      reason: event?.reason || "Previously unhandled rejection was handled"
    }]);
  });
  window.addEventListener("securitypolicyviolation", event => {
    pushDiagnosticEntry("ERROR", "window.securitypolicyviolation", [{
      directive: event?.effectiveDirective || "",
      blockedURI: event?.blockedURI || "",
      sourceFile: event?.sourceFile || "",
      line: event?.lineNumber || 0
    }]);
  });
  pushDiagnosticEntry("INFO", "fantasy-forge.diagnostics", ["Browser console and global error capture installed."]);
  return true;
}
function getCollectionValues(collection) {
  if (!collection) return [];
  if (Array.isArray(collection)) return collection;
  if (Array.isArray(collection.contents)) return collection.contents;
  if (typeof collection.values === "function") {
    try { return Array.from(collection.values()); } catch (_) {}
  }
  try { return Array.from(collection); } catch (_) { return []; }
}
function getDiagnosticEntriesForExport(maxEntries = DIAGNOSTICS_MAX_ENTRIES, maxTotalChars = 1500000) {
  const count = Math.round(clampNumber(maxEntries, DIAGNOSTICS_MAX_ENTRIES, 1, DIAGNOSTICS_MAX_ENTRIES, 1));
  const selected = diagnosticsBuffer.slice(-count);
  const output = [];
  let remaining = Math.max(10000, Number(maxTotalChars) || 900000);
  for (let index = selected.length - 1; index >= 0; index--) {
    const entry = selected[index];
    let data = entry.data;
    let dataText = "";
    try { dataText = JSON.stringify(data); } catch (_) { dataText = "[Data serialization failed]"; }
    // Preserve structured fields for normal entries, but keep pathological or
    // very large console objects from making a single export exceed the budget.
    if (dataText.length > 2400) data = dataText.slice(0, 2200) + "…[data truncated]";
    let compact = {
      timestamp: entry.timestamp,
      level: entry.level,
      source: entry.source,
      message: redactDiagnosticString(entry.message).slice(0, 2400),
      data
    };
    let encoded = JSON.stringify(compact);
    if (encoded.length > remaining) {
      compact = {
        timestamp: entry.timestamp,
        level: entry.level,
        source: entry.source,
        message: redactDiagnosticString(entry.message).slice(0, Math.max(0, Math.min(1200, remaining - 500))),
        data: "[Обрезано для ограничения размера экспорта]"
      };
      encoded = JSON.stringify(compact);
    }
    if (encoded.length > remaining) break;
    output.push(compact);
    remaining -= encoded.length;
  }
  return output.reverse();
}
function findOpenForgeApp(preferredApp = null) {
  if (preferredApp?.element?.querySelector?.("#forge-grid-canvas")) return preferredApp;
  return Object.values(ui?.windows ?? {}).find(app =>
    app?.element?.querySelector?.("#forge-grid-canvas")
  ) ?? null;
}
function buildForgeRuntimeDiagnostics(app = null) {
  const activeApp = findOpenForgeApp(app);
  const materialId = getMaterial(activeApp?._material ||
    activeApp?.element?.querySelector?.("#forge-material-select")?.value)?.id || MATERIALS[0].id;
  const publicState = ForgeGridApp?.sharedState ?? { revision: 0, userId: "", openedByMaterial: {} };
  const canvas = activeApp?.element?.querySelector?.("#forge-grid-canvas") ?? null;
  let rect = null;
  try { rect = canvas?.getBoundingClientRect?.() ?? null; } catch (_) {}
  const openedCellsByMaterial = Object.fromEntries(MATERIALS.map(material =>
    [material.id, Object.keys(publicState.openedByMaterial?.[material.id] ?? {}).length]
  ));
  const openedCellsInCurrentView = activeApp?._opened
    ? Object.keys(activeApp._opened()).length
    : openedCellsByMaterial[materialId];
  return {
    appOpen: Boolean(activeApp),
    materialId,
    viewedUserId: activeApp?._viewUserId || game.user?.id || null,
    publicStateUserId: publicState.userId || null,
    publicStateRevision: Number.isSafeInteger(publicState.revision) ? publicState.revision : 0,
    openedCellsInCurrentView,
    openedCellsByMaterial,
    canvas: {
      connected: Boolean(canvas?.isConnected),
      width: canvas?.width ?? 0,
      height: canvas?.height ?? 0,
      clientWidth: canvas?.clientWidth ?? 0,
      clientHeight: canvas?.clientHeight ?? 0,
      rectWidth: rect?.width ?? 0,
      rectHeight: rect?.height ?? 0
    },
    camera: normalizeCameraState(ForgeGridApp?.viewState && activeApp
      ? ForgeGridApp.viewState.get(activeApp) : null),
    theme: activeApp?.element?.querySelector?.(".forge-grid-shell")?.dataset?.ffTheme || "forge",
    activeWorkspaceTab: activeApp?.tabGroups?.workspace || "grid",
    sceneLayers: activeApp?.element?.querySelectorAll
      ? Array.from(activeApp.element.querySelectorAll("[data-ff-layer]"))
        .map(layer => layer.getAttribute("data-ff-layer"))
      : [],
    sync: {
      socketBound,
      publicRefreshInFlight: Boolean(publicRefreshPromise),
      publicRefreshQueued,
      publicRefreshNeedsRetry
    },
    renderMetrics: (() => {
      const metrics = activeApp?._renderMetrics;
      const samples = Array.isArray(metrics?.samples) ? [...metrics.samples].sort((a, b) => a - b) : [];
      const frames = Array.isArray(metrics?.cameraFrameIntervals) ? metrics.cameraFrameIntervals : [];
      const frameAverage = frames.length ? frames.reduce((sum, value) => sum + value, 0) / frames.length : 0;
      const renderAverage = samples.length ? samples.reduce((sum, value) => sum + value, 0) / samples.length : 0;
      return {
        fullDraws: metrics?.fullDraws || 0,
        partialDraws: metrics?.partialDraws || 0,
        slowDraws: metrics?.slowDraws || 0,
        lastFullDrawMs: metrics?.lastFullDrawMs || 0,
        maxFullDrawMs: Number((metrics?.maxFullDrawMs || 0).toFixed(2)),
        averageFullDrawMs: Number(renderAverage.toFixed(2)),
        cameraSampleCount: frames.length,
        averageCameraFrameMs: Number(frameAverage.toFixed(2)),
        estimatedCameraFps: frameAverage ? Number((1000 / frameAverage).toFixed(1)) : null
      };
    })(),
    uiModes: {
      activeTab: activeApp?.tabGroups?.workspace || "grid",
      colorBrushEnabled: Boolean(activeApp?._edit),
      progressBrushEnabled: Boolean(activeApp?._progressBrushEnabled),
      progressBrushAction: activeApp?._progressBrushAction === "close" ? "close" : "open",
      privateGridVisible: Boolean(activeApp?._gmRevealAll),
      generationPreviewVisible: Boolean(activeApp?._generationPreviewVisible),
      selectedCustomToolId: activeApp?._selectedCustomToolId || null,
      progressScope: activeApp?._gmProgressScope || "selected"
    },
    crafting: (() => {
      const data = normalizeForgeCraftingData(game.settings?.get?.(MODULE_ID, CRAFTING_DATA_KEY));
      const profiles = Object.values(data.profiles);
      const stats = profiles.reduce((sum, profile) => sum + profile.stats.totalCrafts, 0);
      return {
        toolCount: data.tools.length,
        customToolCount: data.tools.filter(tool => !tool.builtin).length,
        profileCount: profiles.length,
        recordedCrafts: stats
      };
    })(),
    browser: {
      online: typeof window.navigator?.onLine === "boolean" ? window.navigator.onLine : null,
      visibilityState: typeof document !== "undefined" ? (document.visibilityState || "unknown") : "unknown"
    }
  };
}
function buildDiagnosticsBundle(app = null, options = {}) {
  const activeGM = getActiveGM();
  app = findOpenForgeApp(app);
  const runtime = buildForgeRuntimeDiagnostics(app);
  const modules = getCollectionValues(game.modules)
    .filter(module => module?.active)
    .map(module => ({
      id: module.id,
      title: module.title || module.id,
      version: module.version || "unknown"
    }));
  const materialId = runtime.materialId;
  const openedCount = runtime.openedCellsInCurrentView;
  return {
    format: "fantasy-forge-diagnostics",
    schemaVersion: 4,
    exportedAt: new Date().toISOString(),
    module: {
      id: MODULE_ID,
      version: game.modules?.get?.(MODULE_ID)?.version || "unknown",
      branch: "release",
      capture: "browser console + global/resource errors + promise rejections + CSP + brush gestures + generation preview + custom tools + player crafting profiles + sync timeline"
    },
    foundry: {
      version: game.version || game.release?.version || "unknown",
      system: {
        id: game.system?.id || "unknown",
        version: game.system?.version || "unknown"
      },
      world: {
        id: game.world?.id || "unknown",
        title: game.world?.title || "unknown"
      }
    },
    user: {
      id: game.user?.id || "unknown",
      name: game.user?.name || "unknown",
      isGM: Boolean(game.user?.isGM),
      activeGMId: activeGM?.id || null
    },
    environment: {
      userAgent: window.navigator?.userAgent || "unknown",
      language: window.navigator?.language || "unknown",
      viewport: {
        width: window.innerWidth || 0,
        height: window.innerHeight || 0,
        devicePixelRatio: window.devicePixelRatio || 1
      },
      url: window.location ? window.location.origin + window.location.pathname : "unknown"
    },
    forge: {
      materialId,
      viewedUserId: app?._viewUserId || null,
      gmOpenScope: game.settings?.get?.(MODULE_ID, GM_OPEN_SCOPE_KEY) === "all" ? "all" : "selected",
      playerOverlayEnabled: Boolean(app?._showPlayersOverlay),
      openedCellsInCurrentView: openedCount,
      privateMapAvailable: Boolean(isCurrentAuthority() && privateGridCache?.seed)
    },
    crafting: runtime.crafting,
    uiModes: runtime.uiModes,
    runtime,
    activeModules: modules,
    entryCountAvailable: diagnosticsBuffer.length,
    entries: getDiagnosticEntriesForExport(
      options.maxEntries ?? DIAGNOSTICS_MAX_ENTRIES,
      options.maxTotalChars ?? 1500000
    )
  };
}
async function collectWorldDiagnosticsBundle(app = null) {
  const users = getWorldUsers().filter(user => user && !user.isBanned);
  const localId = game.user?.id;
  const localBundle = buildDiagnosticsBundle(app, { maxEntries: DIAGNOSTICS_REMOTE_MAX_ENTRIES });
  const targets = users.filter(user => user.active && user.id !== localId);
  const responses = await Promise.all(targets.map(async user => {
    try {
      if (typeof user.query !== "function") throw new Error("User#query недоступен.");
      const remote = await user.query(
        QUERY_DIAGNOSTICS,
        { requestedAt: new Date().toISOString() },
        { timeout: 8000 }
      );
      if (!remote || remote.format !== "fantasy-forge-diagnostics" || remote.user?.id !== user.id) {
        throw new Error("Клиент вернул некорректный диагностический пакет.");
      }
      return { userId: user.id, userName: user.name || user.id, status: "collected", bundle: remote };
    } catch (error) {
      return {
        userId: user.id, userName: user.name || user.id, status: "unavailable",
        reason: redactDiagnosticString(error?.message || String(error))
      };
    }
  }));
  const offline = users.filter(user => !user.active && user.id !== localId).map(user => ({
    userId: user.id,
    userName: user.name || user.id,
    status: "offline",
    reason: "Клиент не подключён к миру."
  }));
  const clients = [
    { userId: localBundle.user.id, userName: localBundle.user.name, status: "collected", bundle: localBundle },
    ...responses,
    ...offline
  ];
  return {
    format: "fantasy-forge-world-diagnostics",
    schemaVersion: 4,
    exportedAt: new Date().toISOString(),
    requestedBy: {
      userId: game.user?.id || "unknown",
      userName: game.user?.name || "unknown",
      isGM: Boolean(game.user?.isGM)
    },
    foundry: {
      version: game.version || game.release?.version || "unknown",
      systemId: game.system?.id || "unknown",
      systemVersion: game.system?.version || "unknown",
      worldId: game.world?.id || "unknown"
    },
    summary: {
      totalWorldUsers: users.length,
      collectedClients: clients.filter(client => client.status === "collected").length,
      unavailableClients: clients.filter(client => client.status === "unavailable").length,
      offlineClients: clients.filter(client => client.status === "offline").length,
      totalEntries: clients.reduce((sum, client) => sum + (client.bundle?.entries?.length ?? 0), 0)
    },
    clients
  };
}
function saveDiagnosticsPayload(payload, filename) {
  // Foundry's supported helper handles the download consistently across browsers.
  if (typeof foundry?.utils?.saveDataToFile === "function") {
    foundry.utils.saveDataToFile(payload, "application/json", filename);
    return "foundry";
  }
  // Fallback for environments where the Foundry download helper is unavailable.
  const blob = new Blob([payload], { type: "application/json;charset=utf-8" });
  const urlApi = window.URL || window.webkitURL;
  if (!urlApi?.createObjectURL) throw new Error("Браузер не поддерживает скачивание диагностического файла.");
  const objectUrl = urlApi.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.style.display = "none";
  (document.body || document.documentElement).appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => urlApi.revokeObjectURL(objectUrl), 10000);
  return "blob";
}
async function downloadDiagnosticsBundle(app = null) {
  if (diagnosticsExportInProgress) {
    ui.notifications.warn("Сбор диагностических логов уже выполняется.");
    return false;
  }
  diagnosticsExportInProgress = true;
  try {
    const bundle = game.user?.isGM
      ? await collectWorldDiagnosticsBundle(app)
      : buildDiagnosticsBundle(app);
    const payload = JSON.stringify(bundle, null, 2);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const isWorldBundle = bundle.format === "fantasy-forge-world-diagnostics";
    const filename = (isWorldBundle ? "fantasy-forge-world-diagnostics-" : "fantasy-forge-diagnostics-") +
      stamp + ".json";
    const downloadMethod = saveDiagnosticsPayload(payload, filename);
    const entryCount = isWorldBundle
      ? bundle.summary.totalEntries
      : bundle.entries.length;
    const clientCount = isWorldBundle ? bundle.summary.collectedClients : 1;
    ui.notifications.info(
      isWorldBundle
        ? "Диагностика скачана: " + clientCount + " клиентов собрано, " +
          bundle.summary.offlineClients + " offline, " + bundle.summary.unavailableClients +
          " не ответили; " + entryCount + " записей."
        : "Диагностика скачана: " + entryCount + " записей."
    );
    recordForgeDiagnostic("diagnostics_exported", {
      entryCount, clientCount, worldBundle: isWorldBundle, downloadMethod
    });
    return true;
  } catch (error) {
    console.error("[Fantasy Forge] Diagnostics export failed.", error);
    ui.notifications.error(error?.message || "Не удалось скачать диагностику.");
    return false;
  } finally {
    diagnosticsExportInProgress = false;
  }
}
installDiagnosticsCapture();

function normalizeCameraState(rawState) {
  const state = isPlainObject(rawState) ? rawState : {};
  return {
    zoom: clampNumber(state.zoom, 1, 1, 24, 1),
    ox: clampNumber(state.ox, 0, -12000, 12000, 1),
    oy: clampNumber(state.oy, 0, -12000, 12000, 1)
  };
}
function isForgeGridApplication(app) {
  return Boolean(app?.element?.querySelector?.("#forge-grid-canvas") && typeof app?._draw === "function");
}
function emitForgeUIFeedback(type, detail = {}) {
  try {
    Hooks.callAll("fantasyForge.uiFeedback", {
      moduleId: MODULE_ID, type: String(type || "action"),
      action: String(detail.action || ""), timestamp: Date.now()
    });
  } catch (error) {
    recordForgeDiagnostic("ui_feedback_hook_failed", { message: error?.message || String(error) }, "WARN");
  }
}

function getSquareGridGeometry(width, height) {
  const safeWidth = Math.max(0, Number(width) || 0);
  const safeHeight = Math.max(0, Number(height) || 0);
  const cellSize = Math.min(safeWidth, safeHeight) / GRID_SIZE;
  const boardSize = cellSize * GRID_SIZE;
  return {
    cellSize,
    boardSize,
    originX: (safeWidth - boardSize) / 2,
    originY: (safeHeight - boardSize) / 2
  };
}

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

class ForgeGridApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static sharedState = { schemaVersion: 3, revision: 0, userId: "", openedByMaterial: {} };
  static gmViewUserId = null;
  static viewState = new WeakMap();
  static TABS = {
    workspace: {
      tabs: [
        { id: "grid", label: "Сетка", icon: "fa-solid fa-table-cells-large" },
        { id: "progress", label: "Мои открытия", icon: "fa-solid fa-chart-simple" },
        { id: "design", label: "Конструктор", icon: "fa-solid fa-wand-magic-sparkles" },
        { id: "players", label: "Игроки", icon: "fa-solid fa-users" },
        { id: "tools", label: "Инструменты", icon: "fa-solid fa-hammer" },
        { id: "rules", label: "Правила", icon: "fa-solid fa-sliders" }
      ],
      initial: "grid"
    }
  };
  static DEFAULT_OPTIONS = {
    id: "fantasy-forge-grid",
    window: { title: "Кузница — рабочее пространство", resizable: true },
    position: { width: 1120, height: 780 },
    classes: ["fantasy-forge"]
  };
  static PARTS = { main: { template: "modules/fantasy-forge/templates/grid.hbs" } };

  static updateSharedState(rawState) {
    const previous = this.sharedState ?? { userId: "", openedByMaterial: {} };
    const next = sanitizePublicState(rawState);
    // A player's profile can change while the GM is looking at another profile.
    // Refresh the all-player schematic first, then preserve the selected view.
    if (isCurrentAuthority()) {
      for (const app of Object.values(ui.windows ?? {})) {
        if (isForgeGridApplication(app) && app._showPlayersOverlay) {
          app._refreshPlayerProgressOverlay?.();
        }
      }
    }
    if (isCurrentAuthority() && this.gmViewUserId && next.userId && next.userId !== this.gmViewUserId) {
      recordForgeDiagnostic("shared_state_update_ignored", {
        reason: "viewed_profile_mismatch", incomingUserId: next.userId,
        viewedUserId: this.gmViewUserId, revision: next.revision
      });
      return 0;
    }
    const userChanged = previous.userId !== next.userId;
    const changedCells = [];
    let removedCells = userChanged;

    // Identify changed cells once. A normal click redraws only one cell;
    // bulk resets/updates fall back to a full repaint.
    for (const material of MATERIALS) {
      const oldCells = previous.openedByMaterial?.[material.id] ?? {};
      const newCells = next.openedByMaterial?.[material.id] ?? {};
      for (const [key, cell] of Object.entries(newCells)) {
        const old = oldCells[key];
        if (!old || old.color !== cell.color || old.result !== cell.result ||
            old.itemType !== cell.itemType || old.colorIndex !== cell.colorIndex ||
            old.colorName !== cell.colorName) {
          changedCells.push({ materialId: material.id, cell });
        }
      }
      for (const key of Object.keys(oldCells)) {
        if (!Object.prototype.hasOwnProperty.call(newCells, key)) removedCells = true;
      }
    }

    this.sharedState = next;
    let redrawn = 0;
    for (const app of Object.values(ui.windows ?? {})) {
      if (!isForgeGridApplication(app)) continue;
      const canvas = app.element?.querySelector("#forge-grid-canvas");
      if (!canvas) continue;

      // The active GM's private map is a separate view; public discoveries
      // must not repaint over it.
      if (isCurrentAuthority() && app._gmRevealAll) {
        app._updateLabels();
        redrawn++;
        continue;
      }

      const materialId = app._material || MATERIALS[0].id;
      const relevant = changedCells
        .filter(change => change.materialId === materialId)
        .map(change => change.cell);
      if (!userChanged && !removedCells && changedCells.length <= 64) {
        if (relevant.length) app._drawCells(relevant);
        app._updateLabels();
      } else {
        app._draw(canvas);
        app._updateLabels();
      }
      redrawn++;
    }
    if (userChanged || removedCells || changedCells.length) {
      recordForgeDiagnostic("shared_state_applied", {
        userId: next.userId, revision: next.revision,
        previousRevision: previous.revision ?? 0,
        changedCellCount: changedCells.length, removedCells, redrawnApps: redrawn,
        selectedMaterialIds: [...new Set(Object.values(ui.windows ?? {})
          .filter(isForgeGridApplication)
          .map(app => app._material || MATERIALS[0].id))]
      });
    }
    return redrawn;
  }

  async _prepareContext(options = {}) {
    const baseContext = typeof super._prepareContext === "function"
      ? await super._prepareContext(options)
      : {};
    let privateMapAvailable = false;
    let progressUsers = [];
    let progressPlayers = [];
    if (isCurrentAuthority()) {
      try {
        const map = await ensurePrivateGrid();
        privateMapAvailable = true;
        const users = game.users?.contents
          ? Array.from(game.users.contents)
          : game.users ? Array.from(game.users) : [];
        const eligible = users.filter(user => user && !user.isBanned);
        progressUsers = eligible.map(user => ({
          id: user.id,
          label: user.name || user.id,
          isGM: Boolean(user.isGM)
        }));
        progressPlayers = progressUsers.filter(user => !user.isGM);
        const selectedStillExists = eligible.some(user => user.id === this._viewUserId);
        if (!selectedStillExists) this._viewUserId = game.user.id;
        this._viewUserId = normalizeUserId(this._viewUserId) || game.user.id;
        this.constructor.gmViewUserId = this._viewUserId;
        this.constructor.updateSharedState(getStoredPublicState(this._viewUserId, map));
      } catch (error) {
        notifyPrivateGridError(error);
        this._viewUserId = this._viewUserId || game.user.id;
        this.constructor.gmViewUserId = this._viewUserId;
      }
    } else {
      this._viewUserId = game.user?.id;
      try { await refreshPublicState(); }
      catch (error) { console.warn("[Fantasy Forge] Could not fetch shared state.", error); }
    }

    const materialProgress = MATERIALS.map(material => {
      const count = Object.keys(this.constructor.sharedState?.openedByMaterial?.[material.id] ?? {}).length;
      return {
        id: material.id, label: material.label, count,
        percent: Math.min(100, Math.round(count / GRID_CELLS * 10000) / 100)
      };
    });
    const craftingData = getForgeCraftingData();
    const craftingUsers = progressUsers.filter(user => !user.isGM).map(user => {
      const profile = getForgeCraftingProfile(craftingData, user.id);
      const assignedTool = craftingData.tools.find(tool => tool.id === profile.toolId) || craftingData.tools[0];
      return {
        ...user,
        initial: String(user.label || "?").slice(0, 1).toUpperCase(),
        mastery: profile.mastery,
        toolId: profile.toolId,
        toolName: assignedTool?.name || DEFAULT_FORGE_TOOL.name,
        totalCrafts: profile.stats.totalCrafts,
        successes: profile.stats.successes,
        failures: profile.stats.failures,
        openedCells: countUserProgressCells(privateMapAvailable ? privateGridCache : null, user.id)
      };
    });
    return {
      ...baseContext,
      materials: MATERIALS, itemTypes: ITEMS,
      materialProgress,
      totalMaterialProgress: materialProgress.reduce((sum, item) => sum + item.count, 0),
      moduleVersion: game.modules?.get?.(MODULE_ID)?.version || "unknown",
      openedCount: Object.keys(this._opened()).length,
      isGM: Boolean(game.user?.isGM),
      isActiveGM: isCurrentAuthority(),
      privateMapAvailable,
      progressUsers,
      progressPlayers,
      craftingUsers,
      craftingTools: craftingData.tools,
      viewedUserId: this._viewUserId,
      gmOpenScope: isCurrentAuthority()
        ? (game.settings.get(MODULE_ID, GM_OPEN_SCOPE_KEY) === "all" ? "all" : "selected")
        : "selected"
    };
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const canvas = this.element.querySelector("#forge-grid-canvas");
    if (!canvas) return;
    if (!this.constructor.viewState.has(this)) {
      let savedCamera = null;
      try { savedCamera = game.settings.get(MODULE_ID, UI_CAMERA_KEY); } catch (_) {}
      this.constructor.viewState.set(this, normalizeCameraState(savedCamera));
    }

    const shell = this.element.querySelector(".forge-grid-shell");
    const themeSelect = this.element.querySelector("#ff-ui-theme");
    let activeTheme = "forge";
    try {
      const savedTheme = game.settings.get(MODULE_ID, UI_THEME_KEY);
      if (UI_THEMES.includes(savedTheme)) activeTheme = savedTheme;
    } catch (_) {}
    if (shell) shell.dataset.ffTheme = activeTheme;
    if (themeSelect) {
      themeSelect.value = activeTheme;
      themeSelect.onchange = async () => {
        const nextTheme = UI_THEMES.includes(themeSelect.value) ? themeSelect.value : "forge";
        if (shell) shell.dataset.ffTheme = nextTheme;
        try {
          await game.settings.set(MODULE_ID, UI_THEME_KEY, nextTheme);
          recordForgeDiagnostic("ui_theme_changed", { theme: nextTheme });
        } catch (error) {
          themeSelect.value = activeTheme;
          if (shell) shell.dataset.ffTheme = activeTheme;
          console.warn("[Fantasy Forge] Could not save interface theme.", error);
        }
      };
    }

    const materialSelect = this.element.querySelector("#forge-material-select");
    const itemSelect = this.element.querySelector("#forge-item-select");
    const viewUserSelect = this.element.querySelector("#forge-gm-view-user");
    const gmOpenScopeSelect = this.element.querySelector("#forge-gm-open-scope");
    const playerOverlayButton = this.element.querySelector("#forge-gm-player-overlay-btn");
    const diagnosticsExportButton = this.element.querySelector("#forge-diagnostics-export-btn");
    if (diagnosticsExportButton) {
      diagnosticsExportButton.onclick = () => downloadDiagnosticsBundle(this);
    }

    if (gmOpenScopeSelect && isCurrentAuthority()) {
      this._gmProgressScope = game.settings.get(MODULE_ID, GM_OPEN_SCOPE_KEY) === "all" ? "all" : "selected";
      gmOpenScopeSelect.value = this._gmProgressScope;
      gmOpenScopeSelect.onchange = async () => {
        const scope = gmOpenScopeSelect.value === "all" ? "all" : "selected";
        try {
          await game.settings.set(MODULE_ID, GM_OPEN_SCOPE_KEY, scope);
          this._gmProgressScope = scope;
          recordForgeDiagnostic("gm_open_scope_changed", { scope, targetUserId: this._viewUserId || game.user.id });
          const map = await ensurePrivateGrid();
          const viewedUserId = this._viewUserId || game.user.id;
          this.constructor.updateSharedState(getStoredPublicState(viewedUserId, map));
          this._draw(canvas);
          this._updateLabels();
          ui.notifications.info(scope === "all"
            ? "Действия GM теперь применяются ко всем профилям."
            : "Действия GM теперь применяются только к выбранному профилю.");
        } catch (error) {
          console.error("[Fantasy Forge] Could not update GM open scope.", error);
          ui.notifications.error(error?.message || "Не удалось изменить режим открытий GM.");
          gmOpenScopeSelect.value = this._gmProgressScope;
        }
      };
    }

    if (playerOverlayButton && isCurrentAuthority()) {
      this._showPlayersOverlay = Boolean(this._showPlayersOverlay);
      if (this._showPlayersOverlay) this._refreshPlayerProgressOverlay();
      this._updatePlayerOverlayControl();
      playerOverlayButton.onclick = () => {
        this._showPlayersOverlay = !this._showPlayersOverlay;
        recordForgeDiagnostic("player_progress_overlay_toggled", { enabled: this._showPlayersOverlay });
        this._draw(canvas);
        this._updatePlayerOverlayControl();
      };
    }

    if (viewUserSelect && isCurrentAuthority()) {
      viewUserSelect.value = this._viewUserId || game.user.id;
      viewUserSelect.onchange = async () => {
        const selected = normalizeUserId(viewUserSelect.value);
        if (!selected || !game.users?.get(selected)) return;
        this._viewUserId = selected;
        this.constructor.gmViewUserId = selected;
        this._gmRevealAll = false;
        this._edit = false;
        this._progressBrushEnabled = false;
        this._progressStroke = null;
        this._syncBrushModeButtons();
        const map = await ensurePrivateGrid();
        this.constructor.updateSharedState(getStoredPublicState(selected, map));
        this._draw(canvas);
        this._updateLabels();
        const progressBrushButton = this.element.querySelector("#forge-progress-brush-mode-btn");
        if (progressBrushButton) progressBrushButton.textContent = "Кисть прогресса ВЫКЛ";
        const progressAction = this.element.querySelector("#forge-progress-brush-action");
        if (progressAction) progressAction.disabled = false;
      };
    }
    if (materialSelect) {
      materialSelect.value = this._material || MATERIALS[0].id;
      materialSelect.onchange = () => {
        const previousMaterialId = this._material || MATERIALS[0].id;
        const nextMaterialId = getMaterial(materialSelect.value)?.id;
        if (!nextMaterialId) {
          materialSelect.value = previousMaterialId;
          return;
        }
        this._material = nextMaterialId;
        this._syncMaterialAccent(nextMaterialId);
        // The copy selector lives inside the GM editor, so resolve it from this
        // application's DOM instead of referencing another method's local.
        const copyMaterialSelect = this.element.querySelector("#forge-progress-copy-material");
        if (copyMaterialSelect && copyMaterialSelect.value !== "all") {
          copyMaterialSelect.value = nextMaterialId;
        }
        recordForgeDiagnostic("material_selection_changed", {
          previousMaterialId, materialId: nextMaterialId,
          isGM: Boolean(game.user?.isGM),
          viewedUserId: isCurrentAuthority() ? (this._viewUserId || game.user.id) : game.user?.id
        });
        // Paint first so the selection change is immediately visible even if a
        // GM-only editor refresh encounters an unrelated error.
        this._draw(canvas);
        this._updateLabels();
        try {
          this._refreshMaterialPalette?.();
        } catch (error) {
          recordForgeDiagnostic("material_editor_refresh_failed", {
            materialId: nextMaterialId, message: error?.message || String(error)
          }, "ERROR");
          console.error("[Fantasy Forge] Could not refresh material editor controls.", error);
        }
        recordForgeDiagnostic("material_selection_redrawn", {
          materialId: nextMaterialId, openedCells: Object.keys(this._opened()).length
        });
      };
    }
    if (itemSelect) {
      itemSelect.value = this._item || ITEMS[0].id;
      itemSelect.onchange = () => { this._item = itemSelect.value; };
    }

    this._bindEditor();
    for (const profileButton of this.element.querySelectorAll?.("[data-ff-open-profile]") ?? []) {
      profileButton.onclick = () => {
        const userId = normalizeUserId(profileButton.dataset.ffOpenProfile);
        if (!userId || !isCurrentAuthority()) return;
        const openProfiles = Object.values(ui.windows ?? {}).filter(app =>
          app instanceof ForgePlayerProfileApp
        );
        const existing = openProfiles.find(app => app.userId === userId);
        if (existing) {
          existing.render({ force: true });
          existing.bringToTop?.();
        } else {
          const offset = (openProfiles.length % 8) * 28;
          new ForgePlayerProfileApp(userId, {
            position: { left: 90 + offset, top: 70 + offset, width: 520, height: 680 }
          }).render({ force: true });
        }
        recordForgeDiagnostic("player_profile_opened", { userId });
      };
    }
    this._syncMaterialAccent(materialSelect?.value || this._material || MATERIALS[0].id);
    this._draw(canvas);
    this._nav(canvas);
    this._bindCanvasPointer(canvas);
    this._bindWorkspaceFeedback();
    this._bindSceneLayerHost();
    this._observeCanvasResize(canvas);
    this._updateLabels();
    this._watchActiveGM();
  }

  _bindEditor() {
    const editor = this.element.querySelector("#forge-gm-editor");
    if (!editor || !isCurrentAuthority()) return;

    const toolsToggle = editor.querySelector("#forge-gm-tools-toggle");
    const toolsPanel = editor.querySelector("#forge-gm-tools-panel");
    const seedInput = editor.querySelector("#forge-seed-input");
    const randomSeedButton = editor.querySelector("#forge-seed-random");
    const generate = editor.querySelector("#forge-generate-btn");
    const resetOpenedInput = editor.querySelector("#forge-reset-opened");
    const profileInput = editor.querySelector("#forge-pattern-profile");
    const patchScaleInput = editor.querySelector("#forge-patch-scale");
    const roughnessInput = editor.querySelector("#forge-edge-roughness");
    const detailInput = editor.querySelector("#forge-edge-detail");
    const detailScaleInput = editor.querySelector("#forge-detail-scale");
    const stretchInput = editor.querySelector("#forge-stretch");
    const colorCountInput = editor.querySelector("#forge-color-count");
    const paletteContainer = editor.querySelector("#forge-palette-swatches");
    const previewCanvas = this.element.querySelector("#forge-generation-preview-canvas");
    const previewStatus = editor.querySelector("#forge-preview-status");
    const previewButton = editor.querySelector("#forge-preview-refresh");
    const previewBrushIndexInput = editor.querySelector("#forge-preview-brush-index");
    const previewBrushSizeInput = editor.querySelector("#forge-preview-brush-size");
    const previewBrushToggle = editor.querySelector("#forge-preview-brush-toggle");
    const previewBrushClear = editor.querySelector("#forge-preview-brush-clear");
    const toolTestToggle = editor.querySelector("#forge-tool-test-toggle");
    const toolTestMastery = editor.querySelector("#forge-tool-test-mastery");
    const toolTestMasteryValue = editor.querySelector("#forge-tool-test-mastery-value");
    const toolTestStatus = editor.querySelector("#forge-tool-test-status");
    const showGridButton = editor.querySelector("#forge-open-grid-btn");
    const brushModeButton = editor.querySelector("#forge-brush-mode-btn");
    const progressBrushButton = editor.querySelector("#forge-progress-brush-mode-btn");
    const progressBrushAction = editor.querySelector("#forge-progress-brush-action");
    const progressCopyFrom = editor.querySelector("#forge-progress-copy-from");
    const progressCopyTo = editor.querySelector("#forge-progress-copy-to");
    const progressCopyMaterial = editor.querySelector("#forge-progress-copy-material");
    const progressCopyMode = editor.querySelector("#forge-progress-copy-mode");
    const progressCopyButton = editor.querySelector("#forge-progress-copy-btn");
    if (progressCopyMaterial) progressCopyMaterial.value = this._material || MATERIALS[0].id;
    const brushColorIndexInput = editor.querySelector("#forge-brush-color-index");
    const brushColorPickerPanel = editor.querySelector("#forge-brush-color-picker-panel");
    const brushColorPickerOptions = editor.querySelector("#forge-brush-color-options");
    const brushColorPickerPageLabel = editor.querySelector("#forge-brush-color-page-label");
    const brushColorPickerPrev = editor.querySelector("#forge-brush-color-page-prev");
    const brushColorPickerNext = editor.querySelector("#forge-brush-color-page-next");
    const palettePageInput = editor.querySelector("#forge-palette-page-number");
    const palettePageTotal = editor.querySelector("#forge-palette-page-count");
    const palettePageRange = editor.querySelector("#forge-palette-page-range");
    const palettePagePrev = editor.querySelector("#forge-palette-page-prev");
    const palettePageNext = editor.querySelector("#forge-palette-page-next");
    const libraryNameInput = editor.querySelector("#forge-pattern-name");
    const librarySelect = editor.querySelector("#forge-pattern-library-list");
    const librarySaveButton = editor.querySelector("#forge-pattern-save");
    const libraryApplyButton = editor.querySelector("#forge-pattern-apply");
    const libraryDeleteButton = editor.querySelector("#forge-pattern-delete");
    const libraryStatus = editor.querySelector("#forge-pattern-library-status");
    const toolSelect = editor.querySelector("#forge-custom-tool-select");
    const toolNameInput = editor.querySelector("#forge-custom-tool-name");
    const toolDescriptionInput = editor.querySelector("#forge-custom-tool-description");
    const toolPatternGrid = editor.querySelector("#forge-custom-tool-pattern");
    const toolCreateButton = editor.querySelector("#forge-custom-tool-create");
    const toolSaveButton = editor.querySelector("#forge-custom-tool-save");
    const toolDeleteButton = editor.querySelector("#forge-custom-tool-delete");
    let toolPatternDraft = [];

    const renderCustomToolEditor = (selectedId, preserveDraft = false) => {
      if (!toolSelect || !toolPatternGrid) return;
      const data = getForgeCraftingData();
      const tools = data.tools;
      const selected = tools.find(tool => tool.id === selectedId) || tools[0];
      toolSelect.replaceChildren();
      for (const tool of tools) {
        const option = document.createElement("option");
        option.value = tool.id;
        option.textContent = tool.name + (tool.builtin ? " · базовый" : "");
        toolSelect.append(option);
      }
      toolSelect.value = selected.id;
      if (toolNameInput) toolNameInput.value = selected.name;
      if (toolDescriptionInput) toolDescriptionInput.value = selected.description || "";
      if (!preserveDraft) toolPatternDraft = normalizeToolPattern(selected.pattern);
      toolPatternDraft = normalizeToolPattern(toolPatternDraft);
      this._customToolDraftState = {
        id: selected.id, name: String(toolNameInput?.value || selected.name),
        pattern: toolPatternDraft.map(([x, y]) => [x, y])
      };
      this._drawGMToolTestOverlay?.();
      const enabled = new Set(toolPatternDraft.map(([x, y]) => x + "," + y));
      toolPatternGrid.replaceChildren();
      for (let y = -TOOL_PATTERN_RADIUS; y <= TOOL_PATTERN_RADIUS; y++) {
        for (let x = -TOOL_PATTERN_RADIUS; x <= TOOL_PATTERN_RADIUS; x++) {
          const key = x + "," + y;
          const cell = document.createElement("button");
          cell.type = "button";
          cell.className = "forge-tool-pattern-cell" + (enabled.has(key) ? " is-selected" : "");
          cell.dataset.x = String(x);
          cell.dataset.y = String(y);
          cell.setAttribute("aria-pressed", String(enabled.has(key)));
          cell.setAttribute("aria-label", "Смещение " + x + ", " + y);
          cell.disabled = selected.builtin;
          cell.onclick = () => {
            if (selected.builtin) return;
            const next = new Set(toolPatternDraft.map(([px, py]) => px + "," + py));
            if (key === "0,0") return;
            if (next.has(key)) next.delete(key);
            else next.add(key);
            toolPatternDraft = [...next].map(entry => entry.split(",").map(Number));
            renderCustomToolEditor(toolSelect.value, true);
            this._drawGMToolTestOverlay();
          };
          toolPatternGrid.append(cell);
        }
      }
      if (toolDeleteButton) {
        toolDeleteButton.disabled = selected.builtin;
        toolDeleteButton.hidden = selected.builtin;
      }
      if (toolNameInput) toolNameInput.disabled = selected.builtin;
      if (toolDescriptionInput) toolDescriptionInput.disabled = selected.builtin;
      if (toolSaveButton) toolSaveButton.disabled = selected.builtin;
      recordForgeDiagnostic("custom_tool_editor_opened", {
        toolId: selected.id, builtin: selected.builtin, points: toolPatternDraft.length
      }, "DEBUG");
    };

    if (toolsPanel) toolsPanel.hidden = false;
    if (toolsToggle && toolsPanel) {
      toolsToggle.setAttribute("aria-expanded", "true");
      toolsToggle.textContent = "Инструменты GM";
      toolsToggle.onclick = () => {
        recordForgeDiagnostic("legacy_tools_toggle_ignored", { reason: "workspace_tabs_replace_nested_dropdowns" }, "DEBUG");
      };
    }

    let paletteDraft = [];
    let paletteNameDraft = [];
    let palettePage = 0;
    let brushPaletteCache = [];
    let selectedBrushColorIndex = Number.isInteger(this._brushColorIndex) ? this._brushColorIndex : 0;
    let brushColorPage = 0;
    let usedColorIndicesCache = { map: null, materialId: null, indices: [] };
    const materialId = () => this._material || MATERIALS[0].id;
    const getUsedBrushColorIndices = () => {
      if (!privateGridCache) return [];
      if (usedColorIndicesCache.map !== privateGridCache || usedColorIndicesCache.materialId !== materialId()) {
        usedColorIndicesCache = {
          map: privateGridCache,
          materialId: materialId(),
          indices: getUsedPaletteIndices(privateGridCache, materialId())
        };
        brushColorPage = 0;
      }
      return usedColorIndicesCache.indices;
    };
    const getLibrary = () => normalizePatternLibrary(game.settings.get(MODULE_ID, PATTERN_LIBRARY_KEY));
    const readSettings = () => normalizeGenerationSettings({
      profile: profileInput.value,
      patchScale: patchScaleInput.value,
      edgeRoughness: roughnessInput.value,
      edgeDetail: detailInput.value,
      detailScale: detailScaleInput.value,
      stretch: stretchInput.value,
      colorCount: colorCountInput.value
    });
    const readPalette = () => {
      return normalizeMaterialPalette(materialId(), paletteDraft, readSettings().colorCount);
    };
    const updateValueLabels = settings => {
      editor.querySelector("#forge-patch-scale-value").textContent = settings.patchScale + " клеток";
      editor.querySelector("#forge-edge-roughness-value").textContent = settings.edgeRoughness.toFixed(1);
      editor.querySelector("#forge-edge-detail-value").textContent = settings.edgeDetail.toFixed(1);
      editor.querySelector("#forge-detail-scale-value").textContent = settings.detailScale + " клеток";
      editor.querySelector("#forge-stretch-value").textContent = settings.stretch.toFixed(1) + "×";
    };
    const getDraftColorName = index =>
      normalizeColorName(paletteNameDraft[index], index);
    const getDraftColorNames = () => {
      const names = {};
      for (let index = 0; index < paletteNameDraft.length; index++) {
        const name = getDraftColorName(index);
        if (name !== "Цвет " + (index + 1)) names[String(index)] = name;
      }
      return names;
    };
    const persistColorName = async (index, rawName) => {
      const name = normalizeColorName(rawName, index);
      paletteNameDraft[index] = name;
      try {
        const previousMap = await ensurePrivateGrid();
        const previousUsed = usedColorIndicesCache.map === previousMap && usedColorIndicesCache.materialId === materialId()
          ? usedColorIndicesCache.indices : null;
        const nextMap = await enqueueProgressOperation(async () => {
          const current = await ensurePrivateGrid();
          const updated = setMaterialColorName(current, materialId(), index, name);
          await persistPrivateMap(updated);
          return updated;
        });
        if (previousUsed) {
          usedColorIndicesCache = { map: nextMap, materialId: materialId(), indices: previousUsed };
        } else {
          usedColorIndicesCache = { map: null, materialId: null, indices: [] };
        }
        updateBrushColorPreview();
        const view = getStoredPublicState(this._viewUserId || game.user.id, nextMap);
        this.constructor.updateSharedState(view);
        broadcastGridChanged();
      } catch (error) {
        console.error("[Fantasy Forge] Could not save individual colour name.", error);
        ui.notifications.warn("Не удалось сохранить название этого цвета.");
      }
    };
    const renderPalettePage = () => {
      const settings = readSettings();
      const bounds = getPalettePageBounds(settings.colorCount, palettePage);
      palettePage = bounds.page;
      paletteContainer.replaceChildren();

      for (let index = bounds.start; index < bounds.end; index++) {
        const row = document.createElement("div");
        row.className = "forge-palette-color";
        const nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.className = "forge-palette-color-name";
        nameInput.maxLength = 48;
        nameInput.dataset.forgePaletteNameIndex = String(index);
        nameInput.value = getDraftColorName(index);
        nameInput.title = "Индивидуальное название цвета " + (index + 1);
        nameInput.addEventListener("input", () => {
          paletteNameDraft[index] = normalizeColorName(nameInput.value, index);
          updateBrushColorPreview();
        });
        nameInput.addEventListener("change", () => {
          const normalized = normalizeColorName(nameInput.value, index);
          nameInput.value = normalized;
          paletteNameDraft[index] = normalized;
          colorInput.title = normalized + " · индекс " + index;
          persistColorName(index, normalized);
        });

        const colorInput = document.createElement("input");
        colorInput.type = "color";
        colorInput.dataset.forgePaletteIndex = String(index);
        colorInput.value = paletteDraft[index];
        colorInput.title = getDraftColorName(index) + " · индекс " + index;
        colorInput.addEventListener("input", () => {
          paletteDraft[index] = colorInput.value;
          schedulePreview();
        });
        colorInput.addEventListener("change", () => {
          paletteDraft[index] = colorInput.value;
          schedulePreview();
        });
        row.append(nameInput, colorInput);
        paletteContainer.append(row);
      }

      palettePageInput.value = String(bounds.page + 1);
      palettePageInput.max = String(bounds.pageCount);
      palettePageTotal.textContent = "из " + bounds.pageCount;
      palettePageRange.textContent = bounds.count
        ? "Цвета " + (bounds.start + 1) + "–" + bounds.end + " из " + bounds.count
        : "Палитра пуста";
      palettePagePrev.disabled = bounds.page <= 0;
      palettePageNext.disabled = bounds.page >= bounds.pageCount - 1;
    };

    const renderPaletteInputs = (
      sourcePalette = paletteDraft,
      requestedCount = readSettings().colorCount,
      sourceNames = null
    ) => {
      const count = Math.round(clampNumber(requestedCount, 4, 2, MAX_COLOR_COUNT, 1));
      const nextPalette = normalizeMaterialPalette(materialId(), sourcePalette, count);
      const sparseNames = normalizeMaterialColorNames(
        materialId(),
        sourceNames ?? privateGridCache?.colorNamesByMaterial?.[materialId()],
        count
      );
      const oldPage = palettePage;
      paletteDraft = nextPalette;
      paletteNameDraft = Array.from({ length: count }, (_, index) =>
        sparseNames[String(index)] || normalizeColorName("", index)
      );
      const pages = Math.max(1, Math.ceil(count / PALETTE_PAGE_SIZE));
      palettePage = Math.min(oldPage, pages - 1);
      renderPalettePage();
    };

    const updateBrushColorPreview = () => {
      const palette = brushPaletteCache.length ? brushPaletteCache : getMaterialPalette(privateGridCache, materialId());
      const used = getUsedBrushColorIndices();
      if (used.length && !used.includes(selectedBrushColorIndex)) selectedBrushColorIndex = used[0];
      if (!used.length) selectedBrushColorIndex = 0;
      selectedBrushColorIndex = Math.round(clampNumber(selectedBrushColorIndex, 0, 0, Math.max(0, palette.length - 1), 1));
      this._brushColorIndex = selectedBrushColorIndex;
      const color = palette[selectedBrushColorIndex] || palette[0] || "#7f858c";
      brushColorIndexInput.textContent = getDraftColorName(selectedBrushColorIndex) + " · " + color;
      brushColorIndexInput.title = "Выбран индекс " + selectedBrushColorIndex + " · " + color +
        ". Нажми, чтобы выбрать другой цвет, уже присутствующий на сетке.";
      brushColorIndexInput.style.setProperty("--forge-selected-color", color);
      if (brushColorPickerPanel && !brushColorPickerPanel.hidden) renderBrushColorPicker();
    };
    const renderBrushColorPicker = () => {
      const palette = brushPaletteCache.length ? brushPaletteCache : getMaterialPalette(privateGridCache, materialId());
      const used = getUsedBrushColorIndices();
      const bounds = getPalettePageBounds(used.length, brushColorPage, PALETTE_PAGE_SIZE);
      brushColorPage = bounds.page;
      brushColorPickerOptions.replaceChildren();
      for (let position = bounds.start; position < bounds.end; position++) {
        const index = used[position];
        const option = document.createElement("button");
        option.type = "button";
        option.className = "forge-brush-color-option";
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", String(index === selectedBrushColorIndex));
        const swatch = document.createElement("span");
        swatch.className = "forge-brush-color-option-swatch";
        swatch.style.backgroundColor = palette[index] || "#7f858c";
        const name = document.createElement("span");
        name.textContent = getDraftColorName(index);
        const hex = document.createElement("code");
        hex.textContent = palette[index] || "#7f858c";
        option.append(swatch, name, hex);
        option.onclick = () => {
          selectedBrushColorIndex = index;
          this._brushColorIndex = index;
          brushColorPickerPanel.hidden = true;
          brushColorIndexInput.setAttribute("aria-expanded", "false");
          updateBrushColorPreview();
        };
        brushColorPickerOptions.append(option);
      }
      brushColorPickerPageLabel.textContent = used.length
        ? (bounds.page + 1) + " / " + bounds.pageCount + " · " + used.length + " цветов на сетке"
        : "На сетке пока нет доступных цветов";
      brushColorPickerPrev.disabled = bounds.page <= 0;
      brushColorPickerNext.disabled = bounds.page >= bounds.pageCount - 1;
    };
    const updateBrushPalette = () => {
      brushPaletteCache = getMaterialPalette(privateGridCache, materialId());
      if (usedColorIndicesCache.map !== privateGridCache || usedColorIndicesCache.materialId !== materialId()) {
        usedColorIndicesCache = { map: null, materialId: null, indices: [] };
      }
      const used = getUsedBrushColorIndices();
      if (used.length && !used.includes(selectedBrushColorIndex)) selectedBrushColorIndex = used[0];
      updateBrushColorPreview();
    };
    const setEditorToMaterial = (map, useSavedMap = true) => {
      const target = materialId();
      const seed = useSavedMap ? getMaterialSeed(map, target) : map.seed;
      const settings = useSavedMap ? getMaterialGeneration(map, target) : map.generation;
      seedInput.value = seed || "";
      profileInput.value = settings.profile;
      patchScaleInput.value = settings.patchScale;
      roughnessInput.value = settings.edgeRoughness;
      detailInput.value = settings.edgeDetail;
      detailScaleInput.value = settings.detailScale;
      stretchInput.value = settings.stretch;
      colorCountInput.value = settings.colorCount;
      const palette = useSavedMap ? getMaterialPalette(map, target) : map.palette;
      renderPaletteInputs(palette, settings.colorCount, map.colorNamesByMaterial?.[target]);
      updateValueLabels(settings);
      updateBrushPalette();
    };
    const updateLibraryList = selectedId => {
      const library = getLibrary();
      librarySelect.replaceChildren();
      for (const pattern of library) {
        if (pattern.targetType !== "material") continue;
        const option = document.createElement("option");
        option.value = pattern.id;
        const material = getMaterial(pattern.materialId);
        const date = pattern.createdAt ? new Date(pattern.createdAt).toLocaleDateString() : "";
        option.textContent = (material?.label || pattern.materialId) + " · " + pattern.name +
          (date ? " · " + date : "");
        librarySelect.append(option);
      }
      if (selectedId && library.some(pattern => pattern.id === selectedId)) {
        librarySelect.value = selectedId;
      }
      libraryApplyButton.disabled = librarySelect.options.length === 0;
      libraryDeleteButton.disabled = librarySelect.options.length === 0;
      if (libraryStatus) {
        libraryStatus.textContent = librarySelect.options.length
          ? "Сохранено паттернов: " + librarySelect.options.length
          : "Библиотека пока пуста.";
      }
    };
    const findSelectedPattern = () => getLibrary().find(pattern =>
      pattern.id === librarySelect.value && pattern.targetType === "material"
    ) ?? null;
    const loadPatternIntoPreview = pattern => {
      if (!pattern) return;
      seedInput.value = pattern.seed;
      profileInput.value = pattern.generation.profile;
      patchScaleInput.value = pattern.generation.patchScale;
      roughnessInput.value = pattern.generation.edgeRoughness;
      detailInput.value = pattern.generation.edgeDetail;
      detailScaleInput.value = pattern.generation.detailScale;
      stretchInput.value = pattern.generation.stretch;
      colorCountInput.value = pattern.generation.colorCount;
      renderPaletteInputs(pattern.palette, pattern.generation.colorCount, pattern.colorNames);
      renderPreview();
    };

    const renderPreview = () => {
      if (this._previewTimer) window.clearTimeout(this._previewTimer);
      this._previewTimer = null;
      let seed = normalizeSeed(seedInput.value);
      if (!seed) {
        seed = makeSeed();
        seedInput.value = seed;
      }
      const targetMaterialId = materialId();
      const settings = readSettings();
      const palette = readPalette();
      try {
        if (!this._generationDraftState ||
            this._generationDraftState.materialId !== targetMaterialId ||
            this._generationDraftState.seed !== seed) {
          this._generationDraftState = { materialId: targetMaterialId, seed, overrides: {} };
        }
        this._generationPreviewPalette = palette;
        renderPatternPreview(previewCanvas, seed, targetMaterialId, settings, palette,
          this._generationDraftState.overrides);
        this._renderGenerationPreview = renderPreview;
        this._syncGenerationPreview();
        const colorNames = getDraftColorNames();
        this._generationPreviewSignature = JSON.stringify({
          seed, materialId: targetMaterialId, settings, palette, colorNames
        });
        updateValueLabels(settings);
        if (previewStatus) {
          previewStatus.textContent = "Предпросмотр готов · " + getMaterial(targetMaterialId).label +
            " · " + seed.slice(0, 12) + (seed.length > 12 ? "…" : "") +
            " · цветов: " + palette.length;
        }
        generate.disabled = false;
        libraryApplyButton.disabled = !findSelectedPattern();
      } catch (error) {
        console.error("[Fantasy Forge] Generation preview failed.", error);
        if (previewStatus) previewStatus.textContent = "Не удалось построить предпросмотр.";
        generate.disabled = true;
        libraryApplyButton.disabled = true;
      }
    };
    const schedulePreview = () => {
      if (this._previewTimer) window.clearTimeout(this._previewTimer);
      if (previewStatus) previewStatus.textContent = "Обновляю предпросмотр…";
      this._previewTimer = window.setTimeout(renderPreview, 140);
    };
    this._scheduleGenerationPreview = schedulePreview;
    this._renderGenerationPreview = renderPreview;
    this._generationPreviewEnabled = this._generationPreviewEnabled !== false;

    const loadCurrentMaterialSettings = () => {
      setEditorToMaterial(privateGridCache, true);
      renderPreview();
    };
    this._refreshMaterialPalette = loadCurrentMaterialSettings;
    this._refreshBrushPalette = updateBrushPalette;

    setEditorToMaterial(privateGridCache, true);
    this._syncBrushModeButtons();
    this._syncMaterialAccent(materialId());

    palettePagePrev.onclick = () => {
      palettePage = Math.max(0, palettePage - 1);
      renderPalettePage();
    };
    palettePageNext.onclick = () => {
      const maxPage = Math.max(0, Math.ceil(readSettings().colorCount / PALETTE_PAGE_SIZE) - 1);
      palettePage = Math.min(maxPage, palettePage + 1);
      renderPalettePage();
    };
    palettePageInput.addEventListener("change", () => {
      const maxPage = Math.max(1, Math.ceil(readSettings().colorCount / PALETTE_PAGE_SIZE));
      palettePage = Math.round(clampNumber(Number(palettePageInput.value) - 1, 0, 0, maxPage - 1, 1));
      renderPalettePage();
    });
    brushColorIndexInput.setAttribute("aria-expanded", "false");
    brushColorIndexInput.onclick = () => {
      brushColorPickerPanel.hidden = !brushColorPickerPanel.hidden;
      brushColorIndexInput.setAttribute("aria-expanded", String(!brushColorPickerPanel.hidden));
      if (!brushColorPickerPanel.hidden) renderBrushColorPicker();
    };
    brushColorPickerPrev.onclick = () => {
      brushColorPage = Math.max(0, brushColorPage - 1);
      renderBrushColorPicker();
    };
    brushColorPickerNext.onclick = () => {
      const totalPages = Math.max(1, Math.ceil(getUsedBrushColorIndices().length / PALETTE_PAGE_SIZE));
      brushColorPage = Math.min(totalPages - 1, brushColorPage + 1);
      renderBrushColorPicker();
    };
    colorCountInput.addEventListener("input", () => {
      const rawCount = Number(colorCountInput.value);
      // Do not shrink the palette while the user is midway through typing a
      // multi-digit value (for example 10,000). Commit/clamp on change instead.
      if (Number.isInteger(rawCount) && rawCount >= 2 && rawCount <= MAX_COLOR_COUNT) {
        renderPaletteInputs(paletteDraft, rawCount);
      }
      schedulePreview();
    });
    colorCountInput.addEventListener("change", () => {
      const settings = readSettings();
      colorCountInput.value = settings.colorCount;
      renderPaletteInputs(paletteDraft, settings.colorCount);
      schedulePreview();
    });
    for (const input of [
      seedInput, profileInput, patchScaleInput, roughnessInput,
      detailInput, detailScaleInput, stretchInput
    ]) {
      input.addEventListener("input", schedulePreview);
      input.addEventListener("change", schedulePreview);
    }
    const syncPreviewBrushButton = () => {
      if (!previewBrushToggle) return;
      previewBrushToggle.textContent = this._generationPreviewBrushEnabled
        ? "Кисть предпросмотра ВКЛ" : "Кисть предпросмотра ВЫКЛ";
      previewBrushToggle.classList.toggle("is-active", Boolean(this._generationPreviewBrushEnabled));
      previewBrushToggle.setAttribute("aria-pressed", String(Boolean(this._generationPreviewBrushEnabled)));
    };
    this._generationPreviewBrushEnabled = false;
    this._generationPreviewBrushIndex = Number(previewBrushIndexInput?.value || 0);
    this._generationPreviewBrushSize = Number(previewBrushSizeInput?.value || 1);
    syncPreviewBrushButton();
    if (previewBrushToggle) previewBrushToggle.onclick = () => {
      this._generationPreviewBrushEnabled = !this._generationPreviewBrushEnabled;
      this._generationPreviewBrushIndex = Number(previewBrushIndexInput?.value || 0);
      this._generationPreviewBrushSize = Number(previewBrushSizeInput?.value || 1);
      syncPreviewBrushButton();
      recordForgeDiagnostic("generation_preview_brush_toggled", {
        enabled: this._generationPreviewBrushEnabled, materialId: materialId()
      });
    };
    if (previewBrushIndexInput) previewBrushIndexInput.onchange = () => {
      const max = Math.max(0, readPalette().length - 1);
      this._generationPreviewBrushIndex = Math.round(clampNumber(
        Number(previewBrushIndexInput.value), 0, 0, max, 1
      ));
      previewBrushIndexInput.value = String(this._generationPreviewBrushIndex);
    };
    if (previewBrushSizeInput) previewBrushSizeInput.onchange = () => {
      this._generationPreviewBrushSize = Math.round(clampNumber(
        Number(previewBrushSizeInput.value), 1, 1, 15, 1
      ));
      previewBrushSizeInput.value = String(this._generationPreviewBrushSize);
    };
    if (previewBrushClear) previewBrushClear.onclick = () => {
      if (this._generationDraftState) this._generationDraftState.overrides = {};
      renderPreview();
      ui.notifications.info("Ручные мазки черновика удалены.");
      recordForgeDiagnostic("generation_preview_brush_cleared", { materialId: materialId() });
    };
    previewButton.onclick = () => {
      this._generationPreviewEnabled = true;
      renderPreview();
      this._syncGenerationPreview();
    };
    const hidePreviewButton = editor.querySelector("#forge-preview-hide");
    if (hidePreviewButton) hidePreviewButton.onclick = () => {
      this._generationPreviewEnabled = false;
      this._generationPreviewBrushEnabled = false;
      syncPreviewBrushButton();
      this._syncGenerationPreview();
      recordForgeDiagnostic("generation_preview_hidden", { materialId: materialId() });
    };
    randomSeedButton.onclick = () => {
      seedInput.value = makeSeed();
      renderPreview();
    };

    showGridButton.onclick = async () => {
      try {
        await ensurePrivateGrid();
        this._progressBrushEnabled = false;
        this._progressStroke = null;
        this._gmRevealAll = !this._gmRevealAll;
        this._gmGridCache = null;
        this._edit = false;
        this._syncBrushModeButtons();
        this._draw(this.element.querySelector("#forge-grid-canvas"));
      } catch (error) {
        console.error("[Fantasy Forge] Could not show private grid.", error);
        ui.notifications.error("Не удалось открыть скрытую сетку GM.");
      }
    };
    brushModeButton.onclick = async () => {
      try {
        await ensurePrivateGrid();
        this._progressBrushEnabled = false;
        this._progressStroke = null;
        if (!this._gmRevealAll && !this._edit) {
          this._gmRevealAll = true;
          this._gmGridCache = null;
        }
        this._edit = !this._edit;
        this._syncBrushModeButtons();
        this._draw(this.element.querySelector("#forge-grid-canvas"));
        recordForgeDiagnostic("color_brush_toggled", { enabled: this._edit, materialId: materialId() });
      } catch (error) {
        ui.notifications.error(error?.message || "Не удалось включить кисть цвета.");
      }
    };

    if (progressBrushAction) {
      progressBrushAction.value = this._progressBrushAction || "open";
      progressBrushAction.onchange = () => {
        this._progressBrushAction = progressBrushAction.value === "close" ? "close" : "open";
        this._syncBrushModeButtons();
      };
    }
    if (progressBrushButton) {
      progressBrushButton.onclick = () => {
        this._progressBrushEnabled = !this._progressBrushEnabled;
        this._progressBrushAction = progressBrushAction?.value === "close" ? "close" : "open";
        this._edit = false;
        if (this._progressBrushEnabled) {
          this._gmRevealAll = false;
          this._gmGridCache = null;
        }
        this._progressStroke = null;
        this._syncBrushModeButtons();
        this._draw(this.element.querySelector("#forge-grid-canvas"));
        recordForgeDiagnostic("progress_brush_toggled", {
          enabled: this._progressBrushEnabled,
          action: this._progressBrushAction,
          materialId: materialId()
        });
      };
    }
    if (progressCopyButton) {
      progressCopyButton.onclick = async () => {
        const sourceId = progressCopyFrom?.value;
        const targetId = progressCopyTo?.value;
        const selectedMaterial = progressCopyMaterial?.value || this._material || MATERIALS[0].id;
        const materialId = selectedMaterial === "all" ? null : selectedMaterial;
        const mode = progressCopyMode?.value === "add" ? "add" : "replace";
        if (!sourceId || !targetId || sourceId === targetId) {
          ui.notifications.warn("Выбери двух разных пользователей.");
          return;
        }
        if (materialId !== null && !getMaterial(materialId)) {
          ui.notifications.warn("Выбери корректную сетку для переноса.");
          return;
        }
        try {
          const result = await enqueueProgressOperation(() =>
            copyUserProgressAndSave(sourceId, targetId, materialId, mode)
          );
          if (targetId === this._viewUserId) this.constructor.updateSharedState(result.view);
          const materialLabel = materialId ? getMaterial(materialId).label : "все материалы";
          const sourceName = game.users.get(sourceId)?.name || sourceId;
          const targetName = game.users.get(targetId)?.name || targetId;
          if (mode === "add") {
            ui.notifications.info(result.addedCells
              ? "Обучение завершено: «" + sourceName + "» передал «" + targetName + "» " +
                result.addedCells + " новых клеток (" + materialLabel + "). Уже открытые клетки получателя сохранены."
              : "Новых клеток нет: у «" + targetName + "» уже открыты все клетки «" + sourceName +
                "» для выбранного переноса. Прогресс не изменён.");
          } else {
            ui.notifications.info("Прогресс «" + sourceName + "» перенесён с полной заменой прогресса «" +
              targetName + "» для «" + materialLabel + "».");
          }
        } catch (error) {
          console.error("[Fantasy Forge] Progress transfer failed.", error);
          ui.notifications.error(error?.message || "Не удалось перенести прогресс.");
        }
      };
    }

    generate.onclick = async () => {
      let seed = normalizeSeed(seedInput.value);
      if (!seed) {
        seed = makeSeed();
        seedInput.value = seed;
        renderPreview();
        return ui.notifications.info("Создан новый seed. Проверь предпросмотр и нажми генерацию ещё раз.");
      }
      const targetMaterialId = materialId();
      const settings = readSettings();
      const palette = readPalette();
      const signature = JSON.stringify({
        seed, materialId: targetMaterialId, settings, palette, colorNames: getDraftColorNames()
      });
      const previewWasCurrent = signature === this._generationPreviewSignature;
      // Generation always commits the current controls in one click. Preview
      // refresh is visual only and must never consume the generation action.
      recordForgeDiagnostic("grid_generation_started", {
        materialId: targetMaterialId, resetOpened: Boolean(resetOpenedInput.checked), previewWasCurrent
      });
      const resetOpened = Boolean(resetOpenedInput.checked);
      try {
        // Grid replacement and progress reset are one serialized transaction.
        // This prevents a player's reveal from being overwritten by a stale map
        // snapshot while the GM is generating or applying a new material grid.
        const result = await enqueueProgressOperation(async () => {
          const oldMap = await ensurePrivateGrid();
          const openedCount = countAllProgressCells(oldMap, targetMaterialId);
          if (resetOpened && openedCount > 0) {
            const confirmed = window.confirm(
              "Закрыть " + openedCount + " открытых клеток у всех игроков для материала «" +
              getMaterial(targetMaterialId).label + "»? Остальные материалы не изменятся."
            );
            if (!confirmed) return null;
          }

          const replacement = replaceMaterialGrid(oldMap, targetMaterialId, {
            seed, generation: settings, palette, colorNames: getDraftColorNames()
          });
          const draftOverrides = this._generationDraftState?.materialId === targetMaterialId &&
            this._generationDraftState?.seed === seed
              ? this._generationDraftState.overrides : {};
          let nextMap = applyGenerationPreviewOverrides(replacement.map, targetMaterialId, draftOverrides);
          if (resetOpened) {
            nextMap = resetUserProgressForMaterial(nextMap, targetMaterialId).map;
          }

          // Persist the replacement and optional reset together, exactly once.
          await persistPrivateMap(nextMap);
          await game.settings.set(MODULE_ID, SEED_KEY, seed);
          return {
            map: nextMap,
            gridDefinitionChanged: replacement.changed,
            openedCount
          };
        });
        if (!result) return;

        privateGridCache = result.map;
        this._generationDraftState = { materialId: targetMaterialId, seed, overrides: {} };
        this._gmGridCache = null;
        this._gmRevealAll = false;
        this._edit = false;
        this._progressBrushEnabled = false;
        this._progressStroke = null;
        if (progressBrushButton) progressBrushButton.textContent = "Кисть прогресса ВЫКЛ";
        privateGridErrorNotified = false;
        updateBrushPalette();
        this._syncBrushModeButtons();
        const nextView = getStoredPublicState(this._viewUserId || game.user.id, result.map);
        this.constructor.updateSharedState(nextView);
        broadcastGridChanged();

        this._draw(this.element.querySelector("#forge-grid-canvas"));
        updateLibraryList();
        renderPreview();
        recordForgeDiagnostic("grid_generation_completed", {
          materialId: targetMaterialId, resetOpened, gridDefinitionChanged: result.gridDefinitionChanged,
          preservedProgress: !resetOpened, progressRevision: result.map.progressRevision
        });
        ui.notifications.info(resetOpened
          ? "Новая сетка материала создана. Открытия этого материала сброшены у всех игроков."
          : result.gridDefinitionChanged
            ? "Новая сетка материала заменена. Существующие открытия сохранены и пересчитаны."
            : "Сетка проверена. Seed, настройки и ручные правки сохранены.");
      } catch (error) {
        recordForgeDiagnostic("grid_generation_failed", { message: error?.message || String(error) }, "ERROR");
        console.error("[Fantasy Forge] Private grid regeneration failed.", error);
        ui.notifications.error(error?.message || "Не удалось пересоздать скрытую сетку.");
      }
    };

    librarySaveButton.onclick = async () => {
      try {
        const map = await ensurePrivateGrid();
        const updated = savePatternToLibrary(
          game.settings.get(MODULE_ID, PATTERN_LIBRARY_KEY),
          map, materialId(), libraryNameInput.value
        );
        await game.settings.set(MODULE_ID, PATTERN_LIBRARY_KEY, updated);
        libraryNameInput.value = "";
        updateLibraryList(updated[updated.length - 1].id);
        ui.notifications.info("Паттерн сохранён в приватную библиотеку GM.");
      } catch (error) {
        ui.notifications.warn(error?.message || "Не удалось сохранить паттерн.");
      }
    };
    librarySelect.onchange = () => loadPatternIntoPreview(findSelectedPattern());

    libraryApplyButton.onclick = async () => {
      const pattern = findSelectedPattern();
      if (!pattern) return ui.notifications.warn("Выбери паттерн из библиотеки.");
      const targetMaterialId = materialId();
      const expectedSignature = JSON.stringify({
        seed: pattern.seed,
        materialId: targetMaterialId,
        settings: pattern.generation,
        palette: normalizeMaterialPalette(targetMaterialId, pattern.palette, pattern.generation.colorCount),
        colorNames: normalizeMaterialColorNames(targetMaterialId, pattern.colorNames, pattern.generation.colorCount)
      });
      if (this._generationPreviewSignature !== expectedSignature) {
        loadPatternIntoPreview(pattern);
        return ui.notifications.info("Предпросмотр паттерна загружен. Проверь его и нажми копирование ещё раз.");
      }

      const resetOpened = Boolean(resetOpenedInput.checked);
      try {
        const result = await enqueueProgressOperation(async () => {
          const previousMap = await ensurePrivateGrid();
          const openedCount = countAllProgressCells(previousMap, targetMaterialId);
          const resetText = resetOpened && openedCount
            ? " Будут закрыты " + openedCount + " открытых клеток у всех игроков для этого материала."
            : " Прогресс всех игроков останется прежним.";
          const confirmed = window.confirm(
            "Скопировать паттерн «" + pattern.name + "» в сетку «" +
            getMaterial(targetMaterialId).label + "»? Seed и ручные изменения этой сетки будут заменены." + resetText
          );
          if (!confirmed) return null;

          let nextMap = applyLibraryPatternToMaterial(previousMap, pattern, targetMaterialId);
          if (resetOpened) {
            nextMap = resetUserProgressForMaterial(nextMap, targetMaterialId).map;
          }

          // Progress reset and pattern application must never be split across
          // writes: players either see the old state or the complete new state.
          await persistPrivateMap(nextMap);
          await game.settings.set(MODULE_ID, SEED_KEY, pattern.seed);
          return { map: nextMap, openedCount };
        });
        if (!result) return;

        privateGridCache = result.map;
        this._gmGridCache = null;
        this._gmRevealAll = false;
        this._edit = false;
        this._progressBrushEnabled = false;
        this._progressStroke = null;
        const nextView = getStoredPublicState(this._viewUserId || game.user.id, result.map);
        this.constructor.updateSharedState(nextView);
        broadcastGridChanged();
        setEditorToMaterial(result.map, true);
        this._syncBrushModeButtons();
        this._draw(this.element.querySelector("#forge-grid-canvas"));
        updateLibraryList(pattern.id);
        renderPreview();
        ui.notifications.info("Паттерн скопирован в сетку «" + getMaterial(targetMaterialId).label + "»." +
          (resetOpened && result.openedCount ? " Открытия этого материала сброшены у всех игроков." : ""));
      } catch (error) {
        console.error("[Fantasy Forge] Pattern library apply failed.", error);
        ui.notifications.error(error?.message || "Не удалось применить паттерн.");
      }
    };

    libraryDeleteButton.onclick = async () => {
      const pattern = findSelectedPattern();
      if (!pattern) return;
      if (!window.confirm("Удалить паттерн «" + pattern.name + "» из библиотеки?")) return;
      const updated = deletePatternFromLibrary(game.settings.get(MODULE_ID, PATTERN_LIBRARY_KEY), pattern.id);
      await game.settings.set(MODULE_ID, PATTERN_LIBRARY_KEY, updated);
      updateLibraryList();
      if (libraryStatus) libraryStatus.textContent = "Паттерн удалён.";
    };

    if (toolSelect) {
      toolSelect.onchange = () => {
        this._selectedCustomToolId = toolSelect.value;
        renderCustomToolEditor(toolSelect.value);
      };
      renderCustomToolEditor(this._selectedCustomToolId || DEFAULT_FORGE_TOOL.id);
    }
    this._gmToolTestMastery = Math.round(clampNumber(
      Number(toolTestMastery?.value || this._gmToolTestMastery || 1), 1, 1, 10, 1
    ));
    this._syncToolTestControls();
    if (toolTestMastery) toolTestMastery.oninput = () => {
      this._gmToolTestMastery = Math.round(clampNumber(Number(toolTestMastery.value), 1, 1, 10, 1));
      if (toolTestMasteryValue) toolTestMasteryValue.textContent = this._gmToolTestMastery + " / 10";
      this._drawGMToolTestOverlay();
    };
    if (toolTestToggle) toolTestToggle.onclick = async () => {
      try {
        const enabling = !this._gmToolTestEnabled;
        if (enabling) await ensurePrivateGrid();
        this._gmToolTestEnabled = enabling;
        if (enabling) {
          this._gmRevealAll = true;
          this._gmGridCache = null;
          this._edit = false;
          this._progressBrushEnabled = false;
          this._progressStroke = null;
          this._gmToolTestCenter = this._gmToolTestCenter || { x: 50, y: 50 };
          this._syncBrushModeButtons();
          ui.notifications.info("Тест инструмента включён. Перемещай курсор по сетке GM.");
        } else {
          ui.notifications.info("Тест инструмента выключен.");
        }
        this._syncToolTestControls();
        this._draw(this.element.querySelector("#forge-grid-canvas"));
        recordForgeDiagnostic("gm_tool_test_toggled", {
          enabled: this._gmToolTestEnabled, toolId: this._customToolDraftState?.id || DEFAULT_FORGE_TOOL.id,
          mastery: this._gmToolTestMastery
        });
      } catch (error) {
        ui.notifications.error(error?.message || "Не удалось включить тест инструмента.");
      }
    };
    if (toolCreateButton) toolCreateButton.onclick = async () => {
      try {
        const created = await enqueueCraftingOperation(async () => {
          assertCurrentAuthority();
          const data = getForgeCraftingData();
          if (data.tools.length >= MAX_CUSTOM_TOOLS + 1) throw new Error("Достигнут лимит пользовательских инструментов.");
          let id = "";
          do {
            id = "tool-" + makeSeed().replace(/[^a-z0-9]/gi, "").slice(0, 20);
          } while (data.tools.some(tool => tool.id === id));
          data.tools.push({
            id, name: "Новый инструмент", description: "",
            pattern: [[0,0]], builtin: false, updatedAt: Date.now()
          });
          await game.settings.set(MODULE_ID, CRAFTING_DATA_KEY, normalizeForgeCraftingData(data));
          return id;
        });
        this._selectedCustomToolId = created;
        renderCustomToolEditor(created);
        ui.notifications.info("Создан пользовательский инструмент. Настрой форму и сохрани её.");
        recordForgeDiagnostic("custom_tool_created", { toolId: created });
      } catch (error) {
        ui.notifications.error(error?.message || "Не удалось создать инструмент.");
      }
    };
    if (toolSaveButton) toolSaveButton.onclick = async () => {
      const id = toolSelect?.value;
      const name = String(toolNameInput?.value || "").trim().slice(0, 64);
      if (!name) return ui.notifications.warn("Укажи название инструмента.");
      const description = String(toolDescriptionInput?.value || "").trim().slice(0, 160);
      const pattern = normalizeToolPattern(toolPatternDraft);
      try {
        await enqueueCraftingOperation(async () => {
          assertCurrentAuthority();
          const data = getForgeCraftingData();
          const tool = data.tools.find(entry => entry.id === id);
          if (!tool || tool.builtin) throw new Error("Выбранный инструмент нельзя изменить.");
          tool.name = name;
          tool.description = description;
          tool.pattern = pattern;
          tool.updatedAt = Date.now();
          await game.settings.set(MODULE_ID, CRAFTING_DATA_KEY, normalizeForgeCraftingData(data));
        });
        renderCustomToolEditor(id);
        ui.notifications.info("Форма инструмента сохранена.");
        recordForgeDiagnostic("custom_tool_saved", { toolId: id, cells: pattern.length });
      } catch (error) {
        ui.notifications.error(error?.message || "Не удалось сохранить инструмент.");
      }
    };
    if (toolDeleteButton) toolDeleteButton.onclick = async () => {
      const id = toolSelect?.value;
      const existing = getForgeCraftingData().tools.find(entry => entry.id === id);
      if (!existing || existing.builtin) return;
      if (!window.confirm("Удалить инструмент «" + existing.name + "»? Профили, использовавшие его, перейдут на стандартный молот.")) return;
      try {
        await enqueueCraftingOperation(async () => {
          assertCurrentAuthority();
          const data = getForgeCraftingData();
          const tool = data.tools.find(entry => entry.id === id);
          if (!tool || tool.builtin) return false;
          data.tools = data.tools.filter(entry => entry.id !== id);
          for (const profile of Object.values(data.profiles)) {
            if (profile.toolId === id) profile.toolId = DEFAULT_FORGE_TOOL.id;
          }
          await game.settings.set(MODULE_ID, CRAFTING_DATA_KEY, normalizeForgeCraftingData(data));
          return true;
        });
        this._selectedCustomToolId = DEFAULT_FORGE_TOOL.id;
        renderCustomToolEditor(DEFAULT_FORGE_TOOL.id);
        ui.notifications.info("Инструмент удалён.");
        recordForgeDiagnostic("custom_tool_deleted", { toolId: id });
      } catch (error) {
        ui.notifications.error(error?.message || "Не удалось удалить инструмент.");
      }
    };

    updateLibraryList();
    updateBrushPalette();
    renderPreview();
    this._syncBrushModeButtons();
    this._syncMaterialAccent(materialId());
  }

  _observeCanvasResize(canvas) {
    this._canvasResizeObserver?.disconnect();
    const Observer = window.ResizeObserver;
    if (!Observer) return;
    this._canvasResizeObserver = new Observer(entries => {
      const rect = entries[0]?.contentRect;
      if (!rect?.width || !rect?.height) return;
      this._draw(canvas);
    });
    this._canvasResizeObserver.observe(canvas);
  }

  _watchActiveGM() {
    if (this._gmWatchTimer) return;
    this._lastActiveGM = getActiveGM()?.id ?? null;
    this._gmWatchTimer = window.setInterval(() => {
      const nextId = getActiveGM()?.id ?? null;
      const changed = nextId !== this._lastActiveGM;
      if (changed) this._lastActiveGM = nextId;

      if (isCurrentAuthority()) {
        if (!changed) return;
        ensurePrivateGrid()
          .then(map => this.constructor.updateSharedState(
            getStoredPublicState(this._viewUserId || game.user.id, map)
          ))
          .catch(notifyPrivateGridError);
        return;
      }

      // Retry while the active GM is absent or the last query failed. Once a
      // profile was fetched successfully, socket invalidations drive updates.
      if (changed || !nextId || publicRefreshNeedsRetry) schedulePublicStateRefresh();
    }, 4000);
  }

  async _onClose(options) {
    if (this._cameraPersistTimer) {
      window.clearTimeout(this._cameraPersistTimer);
      this._cameraPersistTimer = null;
      this._persistCamera(true);
    }
    if (this._cameraDrawFrame != null) {
      if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(this._cameraDrawFrame);
      else window.clearTimeout(this._cameraDrawFrame);
      this._cameraDrawFrame = null;
    }
    if (this._ffFeedbackRoot && this._ffFeedbackHandler) {
      this._ffFeedbackRoot.removeEventListener("click", this._ffFeedbackHandler, true);
      this._ffFeedbackRoot = null;
      this._ffFeedbackHandler = null;
    }
    this._ffPointerCanvas = null;
    if (this._suppressCanvasClickTimer) {
      window.clearTimeout(this._suppressCanvasClickTimer);
      this._suppressCanvasClickTimer = null;
    }
    this._suppressNextCanvasClick = false;
    this._ffSceneLayerHost = null;
    this._ffSceneLayerSignature = null;
    if (this._sceneCameraNotifyTimer) {
      window.clearTimeout(this._sceneCameraNotifyTimer);
      this._sceneCameraNotifyTimer = null;
    }
    if (this._gmWatchTimer) window.clearInterval(this._gmWatchTimer);
    this._gmWatchTimer = null;
    this._canvasResizeObserver?.disconnect();
    this._canvasResizeObserver = null;
    if (this._previewTimer) window.clearTimeout(this._previewTimer);
    this._previewTimer = null;
    this._scheduleGenerationPreview = null;
    this._renderGenerationPreview = null;
    this._generationPreviewVisible = false;
    this._generationPreviewTabActive = false;
    this._refreshBrushPalette = null;
    this._refreshMaterialPalette = null;
    this._brushStroke = null;
    this._progressStroke = null;
    this._progressBrushEnabled = false;
    if (this.constructor.gmViewUserId === this._viewUserId) this.constructor.gmViewUserId = null;
    this._gmRevealAll = false;
    this._edit = false;
    this._gmGridCache = null;
    return super._onClose(options);
  }
  _opened() {
    if (this._progressStroke?.draftOpened) return this._progressStroke.draftOpened;
    return this.constructor.sharedState?.openedByMaterial?.[this._material || MATERIALS[0].id] ?? {};
  }
  _updateLabels() {
    const material = getMaterial(this._material || MATERIALS[0].id);
    const item = ITEMS.find(entry => entry.id === (this._item || ITEMS[0].id));
    const summary = this.element.querySelector("#forge-selection-summary");
    const count = this.element.querySelector("#forge-opened-count");
    const viewedUser = isCurrentAuthority() ? game.users?.get(this._viewUserId || game.user.id) : game.user;
    const viewerLabel = viewedUser?.name ? ` · Игрок: ${viewedUser.name}` : "";
    if (summary && material && item) summary.textContent = `Материал: ${material.label} · Предмет: ${item.label}${viewerLabel}`;
    const openedInMaterial = Object.keys(this._opened()).length;
    if (count) count.textContent = `Раскрыто клеток: ${openedInMaterial}`;
    const currentMaterial = this.element.querySelector("#ff-current-material");
    if (currentMaterial && material) currentMaterial.textContent = material.label;
    const footerStatus = this.element.querySelector("#ff-stage-footer-status");
    if (footerStatus) footerStatus.textContent = "100 × 100 · " + openedInMaterial + " клеток открыто";
  }
  _updateZoomLabel() {
    const label = this.element.querySelector("#forge-zoom-value");
    const view = this.constructor.viewState.get(this);
    if (label && view) label.textContent = `${Math.round(view.zoom * 100)}%`;
  }

  _syncMaterialAccent(materialId) {
    const shell = this.element?.querySelector?.(".forge-grid-shell");
    if (shell && getMaterial(materialId)) shell.dataset.ffMaterial = materialId;
  }

  _syncBrushModeButtons() {
    const colorButton = this.element?.querySelector?.("#forge-brush-mode-btn");
    const progressButton = this.element?.querySelector?.("#forge-progress-brush-mode-btn");
    const fullGridButton = this.element?.querySelector?.("#forge-open-grid-btn");
    const progressAction = this._progressBrushAction === "close" ? "close" : "open";
    const setState = (button, active, onText, offText) => {
      if (!button) return;
      button.classList?.toggle("is-active", Boolean(active));
      button.setAttribute?.("aria-pressed", String(Boolean(active)));
      button.textContent = active ? onText : offText;
    };
    setState(colorButton, Boolean(this._edit), "Кисть цвета ВКЛ", "Кисть цвета ВЫКЛ");
    setState(progressButton, Boolean(this._progressBrushEnabled),
      progressAction === "close" ? "Кисть закрытия ВКЛ" : "Кисть открытия ВКЛ",
      progressAction === "close" ? "Кисть закрытия ВЫКЛ" : "Кисть открытия ВЫКЛ");
    setState(fullGridButton, Boolean(this._gmRevealAll), "Скрыть сетку", "Показать сетку");
    if (fullGridButton) fullGridButton.title = this._gmRevealAll
      ? "Скрыть полную скрытую сетку GM" : "Показать полную скрытую сетку GM";
  }

  _syncGenerationPreview() {
    const canvas = this.element?.querySelector?.("#forge-generation-preview-canvas");
    if (!canvas) return;
    const visible = Boolean(this._generationPreviewEnabled && this._generationPreviewTabActive);
    this._generationPreviewVisible = visible;
    canvas.hidden = !visible;
    canvas.setAttribute?.("aria-hidden", String(!visible));
    const board = this.element?.querySelector?.("#forge-grid-canvas");
    const image = this.element?.querySelector?.("#ff-grid-image");
    if (board?.style) board.style.opacity = visible ? "0" : "1";
    if (image?.style) image.style.opacity = visible ? "0" : "1";
    if (!board || !visible) return;
    const width = board.clientWidth || 700;
    const height = board.clientHeight || 650;
    const view = this.constructor.viewState.get(this) || { zoom: 1, ox: 0, oy: 0 };
    const geometry = this._getGridGeometry(width, height);
    canvas.style.left = geometry.originX + "px";
    canvas.style.top = geometry.originY + "px";
    canvas.style.width = geometry.boardSize + "px";
    canvas.style.height = geometry.boardSize + "px";
    canvas.style.transform = "translate(" +
      (view.ox + geometry.originX * (view.zoom - 1)) + "px, " +
      (view.oy + geometry.originY * (view.zoom - 1)) + "px) scale(" + view.zoom + ")";
    canvas.style.transformOrigin = "top left";
  }


  _drawGenerationPreviewCells(cells) {
    const canvas = this.element?.querySelector?.("#forge-generation-preview-canvas");
    const state = this._generationDraftState;
    const palette = this._generationPreviewPalette;
    if (!canvas || canvas.hidden || !state || !Array.isArray(cells) || !palette?.length) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const width = canvas.width, height = canvas.height;
    const cellWidth = width / GRID_SIZE, cellHeight = height / GRID_SIZE;
    for (const cell of cells) {
      if (!Number.isInteger(cell?.x) || !Number.isInteger(cell?.y) ||
          cell.x < 0 || cell.y < 0 || cell.x >= GRID_SIZE || cell.y >= GRID_SIZE) continue;
      const index = state.overrides[cell.x + "," + cell.y];
      if (!Number.isInteger(index) || index < 0 || index >= palette.length) continue;
      const left = Math.round(cell.x * cellWidth);
      const top = Math.round(cell.y * cellHeight);
      const right = Math.round((cell.x + 1) * cellWidth);
      const bottom = Math.round((cell.y + 1) * cellHeight);
      context.fillStyle = palette[index];
      context.fillRect(left, top, right - left, bottom - top);
      context.strokeStyle = "rgba(255,255,255,.16)";
      context.lineWidth = 1;
      context.strokeRect(left + .5, top + .5, Math.max(0, right - left - 1), Math.max(0, bottom - top - 1));
    }
  }

  _beginGenerationPreviewStroke(x, y) {
    if (!this._generationPreviewVisible || !this._generationPreviewBrushEnabled ||
        !this._generationDraftState || !this._generationPreviewPalette?.length) return;
    this._generationPreviewStroke = {
      last: null,
      colorIndex: Math.round(clampNumber(this._generationPreviewBrushIndex, 0, 0,
        this._generationPreviewPalette.length - 1, 1)),
      brushSize: Math.round(clampNumber(this._generationPreviewBrushSize, 1, 1, 15, 1)),
      changed: new Map()
    };
    this._paintGenerationPreviewSegment(x, y);
  }

  _paintGenerationPreviewSegment(x, y) {
    const stroke = this._generationPreviewStroke;
    const draft = this._generationDraftState;
    if (!stroke || !draft) return;
    const changedNow = new Map();
    const paintAt = (cx, cy) => {
      const start = -Math.floor((stroke.brushSize - 1) / 2);
      for (let dy = 0; dy < stroke.brushSize; dy++) {
        for (let dx = 0; dx < stroke.brushSize; dx++) {
          const px = cx + start + dx, py = cy + start + dy;
          if (px < 0 || py < 0 || px >= GRID_SIZE || py >= GRID_SIZE) continue;
          const key = px + "," + py;
          draft.overrides[key] = stroke.colorIndex;
          const cell = { x: px, y: py };
          stroke.changed.set(key, cell);
          changedNow.set(key, cell);
        }
      }
    };
    if (!stroke.last) paintAt(x, y);
    else {
      const dx = x - stroke.last.x, dy = y - stroke.last.y;
      const steps = Math.max(Math.abs(dx), Math.abs(dy));
      for (let step = 1; step <= Math.max(1, steps); step++) {
        paintAt(
          Math.round(stroke.last.x + dx * step / Math.max(1, steps)),
          Math.round(stroke.last.y + dy * step / Math.max(1, steps))
        );
      }
    }
    stroke.last = { x, y };
    this._drawGenerationPreviewCells([...changedNow.values()]);
  }

  _finishGenerationPreviewStroke() {
    const stroke = this._generationPreviewStroke;
    this._generationPreviewStroke = null;
    if (!stroke?.changed?.size) return;
    recordForgeDiagnostic("generation_preview_stroke", {
      materialId: this._generationDraftState?.materialId || this._material,
      changedCells: stroke.changed.size,
      colorIndex: stroke.colorIndex,
      brushSize: stroke.brushSize
    });
  }

  _drawGMToolTestOverlay() {
    const canvas = this.element?.querySelector?.("#forge-tool-test-canvas");
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    if (canvas.width !== 600) canvas.width = 600;
    if (canvas.height !== 600) canvas.height = 600;
    context.clearRect(0, 0, canvas.width, canvas.height);
    if (!this._gmToolTestEnabled || !this._gmToolTestCenter) return;
    const pattern = this._customToolDraftState?.pattern || DEFAULT_FORGE_TOOL.pattern;
    const mastery = Math.round(clampNumber(this._gmToolTestMastery, 1, 1, 10, 1));
    const footprint = scaleForgeToolPattern(pattern, mastery);
    const center = this._gmToolTestCenter;
    const cellSize = canvas.width / GRID_SIZE;
    let visibleCells = 0;
    for (const [dx, dy] of footprint) {
      const x = center.x + dx, y = center.y + dy;
      if (x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) continue;
      visibleCells++;
      const left = Math.round(x * cellSize), top = Math.round(y * cellSize);
      const right = Math.round((x + 1) * cellSize), bottom = Math.round((y + 1) * cellSize);
      context.fillStyle = (dx === 0 && dy === 0) ? "rgba(255,220,130,.72)" : "rgba(77,205,225,.46)";
      context.fillRect(left, top, right - left, bottom - top);
      context.strokeStyle = "rgba(255,255,255,.95)";
      context.lineWidth = 1.5;
      context.strokeRect(left + .75, top + .75, Math.max(0, right - left - 1.5), Math.max(0, bottom - top - 1.5));
    }
    const status = this.element?.querySelector?.("#forge-tool-test-status");
    if (status) {
      const toolName = this._customToolDraftState?.name || DEFAULT_FORGE_TOOL.name;
      status.textContent = toolName + " · мастерство " + mastery + " · клеток: " + visibleCells +
        " · центр (" + center.x + ", " + center.y + "). Тест не меняет прогресс.";
    }
  }

  _syncToolTestControls() {
    const button = this.element?.querySelector?.("#forge-tool-test-toggle");
    const mastery = this.element?.querySelector?.("#forge-tool-test-mastery");
    const output = this.element?.querySelector?.("#forge-tool-test-mastery-value");
    if (mastery) {
      mastery.value = String(this._gmToolTestMastery || 1);
      mastery.disabled = !this._gmToolTestEnabled;
    }
    if (output) output.textContent = String(this._gmToolTestMastery || 1) + " / 10";
    if (button) {
      button.textContent = this._gmToolTestEnabled ? "Выключить тест формы" : "Включить тест на сетке";
      button.classList.toggle("is-active", Boolean(this._gmToolTestEnabled));
      button.setAttribute("aria-pressed", String(Boolean(this._gmToolTestEnabled)));
    }
    this._drawGMToolTestOverlay();
  }

  _getGridGeometry(width, height) {
    return getSquareGridGeometry(width, height);
  }

  _gridScreenX(index, geometry, view, dpr) {
    return Math.round((view.ox + (geometry.originX + index * geometry.cellSize) * view.zoom) * dpr);
  }

  _gridScreenY(index, geometry, view, dpr) {
    return Math.round((view.oy + (geometry.originY + index * geometry.cellSize) * view.zoom) * dpr);
  }

  _getVisibleCells() {
    const activeMap = this._brushStroke?.map || privateGridCache;
    if (isCurrentAuthority() && this._gmRevealAll && activeMap) {
      const materialId = this._material || MATERIALS[0].id;
      if (!this._gmGridCache || this._gmGridCache.map !== activeMap || this._gmGridCache.materialId !== materialId) {
        this._gmGridCache = { map: activeMap, materialId, cells: buildPrivateGridSnapshot(activeMap, materialId) };
      }
      return this._gmGridCache.cells;
    }
    return this._opened();
  }

  _drawPlayerOverlayCell(context, left, top, right, bottom, playerCount) {
    if (!playerCount || right <= left || bottom <= top) return;
    const width = right - left, height = bottom - top;
    context.fillStyle = "rgba(255, 170, 35, .28)";
    context.fillRect(left, top, width, height);
    context.strokeStyle = "rgba(255, 188, 70, .98)";
    context.lineWidth = 1.5;
    context.strokeRect(left + .5, top + .5, Math.max(0, width - 1), Math.max(0, height - 1));
    if (width >= 18 && height >= 18) {
      context.fillStyle = "rgba(20, 17, 12, .9)";
      context.font = "bold " + Math.max(9, Math.min(12, Math.floor(height * .55))) + "px sans-serif";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(String(playerCount), left + width / 2, top + height / 2);
    }
  }

  _updatePlayerOverlayControl() {
    const button = this.element?.querySelector("#forge-gm-player-overlay-btn");
    const status = this.element?.querySelector("#forge-gm-player-overlay-count");
    const count = Object.keys(this._playerProgressOverlayCounts ?? {}).length;
    if (button) {
      button.textContent = this._showPlayersOverlay ? "Скрыть открытия игроков" : "Показать открытия игроков";
      button.setAttribute("aria-pressed", String(Boolean(this._showPlayersOverlay)));
    }
    if (status) {
      status.textContent = this._showPlayersOverlay
        ? "Схематично отмечено уникальных клеток: " + count
        : "Открытия игроков: скрыты";
    }
  }

  _refreshPlayerProgressOverlay() {
    if (!isCurrentAuthority() || !this._showPlayersOverlay || !privateGridCache) return;
    const materialId = this._material || MATERIALS[0].id;
    const previous = this._playerProgressOverlayCounts ?? {};
    const users = getWorldUsers();
    const details = buildPlayersProgressDetails(privateGridCache, materialId, users);
    const next = Object.fromEntries(Object.entries(details).map(([key, names]) => [key, names.length]));
    const changed = [];
    const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
    for (const key of keys) {
      if ((previous[key] ?? 0) === (next[key] ?? 0)) continue;
      const match = /^(\d+),(\d+)$/.exec(key);
      if (match) changed.push({ x: Number(match[1]), y: Number(match[2]) });
    }
    this._playerProgressOverlayCounts = next;
    this._playerProgressOverlayDetails = details;
    this._playerProgressOverlayMap = privateGridCache;
    this._playerProgressOverlayMaterial = materialId;
    const canvas = this.element?.querySelector("#forge-grid-canvas");
    if (canvas?.isConnected && changed.length) {
      if (changed.length > 160) this._draw(canvas);
      else this._drawCells(changed);
    }
    this._updatePlayerOverlayControl();
  }

  _drawCells(cells) {
    const canvas = this.element?.querySelector("#forge-grid-canvas");
    if (!canvas?.isConnected || !Array.isArray(cells) || !cells.length) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const width = canvas.clientWidth || 700, height = canvas.clientHeight || 650;
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const geometry = this._getGridGeometry(width, height);
    const renderView = { zoom: 1, ox: 0, oy: 0 };
    const visibleCells = this._getVisibleCells();
    const valid = cells.filter(cell =>
      Number.isInteger(cell?.x) && Number.isInteger(cell?.y) &&
      cell.x >= 0 && cell.y >= 0 && cell.x < GRID_SIZE && cell.y < GRID_SIZE
    );
    for (const cell of valid) {
      const key = cell.x + "," + cell.y;
      const base = visibleCells[key];
      const left = this._gridScreenX(cell.x, geometry, renderView, dpr);
      const right = this._gridScreenX(cell.x + 1, geometry, renderView, dpr);
      const top = this._gridScreenY(cell.y, geometry, renderView, dpr);
      const bottom = this._gridScreenY(cell.y + 1, geometry, renderView, dpr);
      context.fillStyle = base ? safeColor(base.color) : "#20232a";
      context.fillRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
      if (isCurrentAuthority() && this._showPlayersOverlay) {
        this._drawPlayerOverlayCell(context, left, top, right, bottom, this._playerProgressOverlayCounts?.[key] ?? 0);
      }
    }
    context.fillStyle = "rgba(255,255,255,.24)";
    for (const cell of valid) {
      const left = this._gridScreenX(cell.x, geometry, renderView, dpr);
      const right = this._gridScreenX(cell.x + 1, geometry, renderView, dpr);
      const top = this._gridScreenY(cell.y, geometry, renderView, dpr);
      const bottom = this._gridScreenY(cell.y + 1, geometry, renderView, dpr);
      context.fillRect(left, top, 1, Math.max(0, bottom - top));
      context.fillRect(right, top, 1, Math.max(0, bottom - top));
      context.fillRect(left, top, Math.max(0, right - left), 1);
      context.fillRect(left, bottom, Math.max(0, right - left), 1);
    }
    const metrics = this._renderMetrics ||= { fullDraws: 0, partialDraws: 0, slowDraws: 0, samples: [], cameraFrameIntervals: [] };
    metrics.partialDraws++;
    metrics.lastPartialCellCount = valid.length;
  }


  _draw(canvas) {
    if (!canvas?.isConnected) return;
    const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    const context = canvas.getContext("2d");
    if (!context) return;
    const opened = this._getVisibleCells();
    const materialId = this._material || MATERIALS[0].id;
    if (isCurrentAuthority() && this._showPlayersOverlay && privateGridCache &&
        (this._playerProgressOverlayMap !== privateGridCache ||
         this._playerProgressOverlayMaterial !== materialId ||
         !this._playerProgressOverlayDetails)) {
      this._refreshPlayerProgressOverlay();
    }
    const width = canvas.clientWidth || 700, height = canvas.clientHeight || 650;
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, pixelWidth, pixelHeight);
    context.imageSmoothingEnabled = false;

    const view = this.constructor.viewState.get(this) ?? { zoom: 1, ox: 0, oy: 0 };
    const renderView = { zoom: 1, ox: 0, oy: 0 };
    const geometry = this._getGridGeometry(width, height);
    this._syncSceneLayers(canvas, width, height, pixelWidth, pixelHeight, view, geometry);
    const sceneRoot = this.element?.querySelector?.("#ff-scene-layers");
    const imageRevealMode = Boolean(sceneRoot?.dataset?.ffRevealMode === "image" &&
      sceneRoot.querySelector("#ff-grid-image")?.complete &&
      sceneRoot.querySelector("#ff-grid-image")?.naturalWidth > 0);
    if (imageRevealMode) {
      const left = this._gridScreenX(0, geometry, renderView, dpr);
      const right = this._gridScreenX(GRID_SIZE, geometry, renderView, dpr);
      const top = this._gridScreenY(0, geometry, renderView, dpr);
      const bottom = this._gridScreenY(GRID_SIZE, geometry, renderView, dpr);
      context.fillStyle = "#20232a";
      context.fillRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
    }
    for (const cell of Object.values(opened)) {
      const left = this._gridScreenX(cell.x, geometry, renderView, dpr);
      const right = this._gridScreenX(cell.x + 1, geometry, renderView, dpr);
      const top = this._gridScreenY(cell.y, geometry, renderView, dpr);
      const bottom = this._gridScreenY(cell.y + 1, geometry, renderView, dpr);
      if (imageRevealMode) context.clearRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
      else {
        context.fillStyle = safeColor(cell.color);
        context.fillRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
      }
    }
    if (isCurrentAuthority() && this._showPlayersOverlay) {
      for (const [key, count] of Object.entries(this._playerProgressOverlayCounts ?? {})) {
        if (!count) continue;
        const match = /^(\d+),(\d+)$/.exec(key);
        if (!match) continue;
        const x = Number(match[1]), y = Number(match[2]);
        const left = this._gridScreenX(x, geometry, renderView, dpr);
        const right = this._gridScreenX(x + 1, geometry, renderView, dpr);
        const top = this._gridScreenY(y, geometry, renderView, dpr);
        const bottom = this._gridScreenY(y + 1, geometry, renderView, dpr);
        this._drawPlayerOverlayCell(context, left, top, right, bottom, count);
      }
      this._updatePlayerOverlayControl();
    }
    context.fillStyle = "rgba(255,255,255,.24)";
    const boardLeft = this._gridScreenX(0, geometry, renderView, dpr);
    const boardRight = this._gridScreenX(GRID_SIZE, geometry, renderView, dpr);
    const boardTop = this._gridScreenY(0, geometry, renderView, dpr);
    const boardBottom = this._gridScreenY(GRID_SIZE, geometry, renderView, dpr);
    for (let index = 0; index <= GRID_SIZE; index++) {
      const x = this._gridScreenX(index, geometry, renderView, dpr);
      const y = this._gridScreenY(index, geometry, renderView, dpr);
      context.fillRect(x, boardTop, 1, Math.max(0, boardBottom - boardTop));
      context.fillRect(boardLeft, y, Math.max(0, boardRight - boardLeft), 1);
    }
    this._syncGenerationPreview();
    this._drawGMToolTestOverlay?.();
    this._updateZoomLabel();
    const elapsed = Math.max(0, (typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt);
    const metrics = this._renderMetrics ||= {
      fullDraws: 0, partialDraws: 0, slowDraws: 0, lastFullDrawMs: 0, maxFullDrawMs: 0,
      samples: [], cameraFrameIntervals: []
    };
    metrics.fullDraws++;
    metrics.lastFullDrawMs = Number(elapsed.toFixed(2));
    metrics.maxFullDrawMs = Math.max(metrics.maxFullDrawMs, elapsed);
    metrics.samples.push(elapsed);
    if (metrics.samples.length > 120) metrics.samples.shift();
    if (elapsed > 20) {
      metrics.slowDraws++;
      const now = Date.now();
      if (!metrics.lastSlowDiagnosticAt || now - metrics.lastSlowDiagnosticAt > 3000) {
        metrics.lastSlowDiagnosticAt = now;
        recordForgeDiagnostic("canvas_full_draw_slow", {
          elapsedMs: Number(elapsed.toFixed(2)), openedCells: Object.keys(opened).length,
          materialId, dpr, zoom: view.zoom
        }, "WARN");
      }
    }
  }


  _syncSceneLayers(canvas, width, height, pixelWidth, pixelHeight, view, geometry) {
    const root = this.element?.querySelector?.("#ff-scene-layers");
    if (!root) return;
    const boardTranslateX = view.ox + geometry.originX * (view.zoom - 1);
    const boardTranslateY = view.oy + geometry.originY * (view.zoom - 1);
    const transform = "translate(" + boardTranslateX + "px, " + boardTranslateY + "px) scale(" + view.zoom + ")";
    const mainCanvas = root.querySelector("#forge-grid-canvas");
    if (mainCanvas) {
      const mainTransform = "translate(" + view.ox + "px, " + view.oy + "px) scale(" + view.zoom + ")";
      if (mainCanvas.style.transform !== mainTransform) mainCanvas.style.transform = mainTransform;
      mainCanvas.style.transformOrigin = "top left";
    }
    const image = root.querySelector("#ff-grid-image");
    const overlay = root.querySelector("#ff-board-overlay");
    const effects = root.querySelector("#ff-effects-canvas");
    const preview = root.querySelector("#forge-generation-preview-canvas");
    const toolTest = root.querySelector("#forge-tool-test-canvas");
    const applyBoardGeometry = element => {
      if (!element) return;
      const values = {
        left: geometry.originX + "px",
        top: geometry.originY + "px",
        width: geometry.boardSize + "px",
        height: geometry.boardSize + "px",
        transform
      };
      for (const [key, value] of Object.entries(values)) {
        if (element.style[key] !== value) element.style[key] = value;
      }
    };
    applyBoardGeometry(image);
    applyBoardGeometry(overlay);
    applyBoardGeometry(preview);
    applyBoardGeometry(toolTest);
    const previewVisible = Boolean(this._generationPreviewEnabled && this._generationPreviewTabActive);
    if (preview) {
      preview.style.opacity = "0.9";
      preview.hidden = !previewVisible;
    }
    if (mainCanvas) mainCanvas.style.opacity = previewVisible ? "0" : "1";
    if (image) image.style.opacity = previewVisible ? "0" : "1";
    if (toolTest) toolTest.hidden = !Boolean(this._gmToolTestEnabled);
    if (effects) {
      if (effects.width !== pixelWidth) effects.width = pixelWidth;
      if (effects.height !== pixelHeight) effects.height = pixelHeight;
    }
    const signature = [width, height, view.zoom, view.ox, view.oy].join(":");
    if (this._ffSceneLayerSignature !== signature) {
      this._ffSceneLayerSignature = signature;
      // Notify extensions after camera motion settles. Their scene layers already
      // share the DOM transform and do not need per-pointermove callbacks.
      if (this._sceneCameraNotifyTimer) window.clearTimeout(this._sceneCameraNotifyTimer);
      const payload = {
        app: this, canvas, image, overlay, effects,
        camera: normalizeCameraState(view),
        geometry: { ...geometry },
        viewport: { width, height }
      };
      this._sceneCameraNotifyTimer = window.setTimeout(() => {
        this._sceneCameraNotifyTimer = null;
        if (!this.element?.isConnected) return;
        try {
          Hooks.callAll("fantasyForge.sceneCameraUpdated", payload);
        } catch (error) {
          recordForgeDiagnostic("scene_camera_hook_failed", { message: error?.message || String(error) }, "WARN");
        }
      }, 100);
    }
  }

  _applyCameraTransform(canvas) {
    if (!canvas?.isConnected) return;
    const view = this.constructor.viewState.get(this) || { zoom: 1, ox: 0, oy: 0 };
    const width = canvas.clientWidth || 700, height = canvas.clientHeight || 650;
    const geometry = this._getGridGeometry(width, height);
    const transform = "translate(" + view.ox + "px, " + view.oy + "px) scale(" + view.zoom + ")";
    if (canvas.style) {
      if (canvas.style.transform !== transform) canvas.style.transform = transform;
      canvas.style.transformOrigin = "top left";
    }
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    this._syncSceneLayers(canvas, width, height,
      Math.max(1, Math.round(width * dpr)), Math.max(1, Math.round(height * dpr)), view, geometry);
    this._updateZoomLabel();
  }

  _scheduleCameraDraw(canvas) {
    if (this._cameraDrawFrame != null) return;
    const draw = timestamp => {
      this._cameraDrawFrame = null;
      if (!canvas?.isConnected) return;
      const now = Number.isFinite(timestamp) ? timestamp : Date.now();
      const metrics = this._renderMetrics ||= {
        fullDraws: 0, partialDraws: 0, slowDraws: 0, lastFullDrawMs: 0,
        maxFullDrawMs: 0, samples: [], cameraFrameIntervals: []
      };
      if (metrics.lastCameraFrameAt) {
        metrics.cameraFrameIntervals.push(now - metrics.lastCameraFrameAt);
        if (metrics.cameraFrameIntervals.length > 120) metrics.cameraFrameIntervals.shift();
      }
      metrics.lastCameraFrameAt = now;
      this._applyCameraTransform(canvas);
    };
    if (typeof window.requestAnimationFrame === "function") {
      this._cameraDrawFrame = window.requestAnimationFrame(draw);
    } else {
      this._cameraDrawFrame = window.setTimeout(() => draw(Date.now()), 16);
    }
  }
  _bindCanvasPointer(canvas) {
    if (!canvas) return;
    if (this._ffPointerCanvas === canvas) return;
    this._ffPointerCanvas = canvas;
    const getSize = () => ({
      width: canvas.clientWidth || 700,
      height: canvas.clientHeight || 650
    });
    const getCell = event => {
      const { width, height } = getSize();
      return this._eventToGridCell(event, canvas, width, height, this.constructor.viewState.get(this));
    };

    canvas.oncontextmenu = async event => {
      if (event.button !== 2) return;
      const view = this.constructor.viewState.get(this);
      if (isCurrentAuthority() && (this._edit || this._progressBrushEnabled ||
          this._generationPreviewVisible || this._gmToolTestEnabled)) {
        event.preventDefault();
        return;
      }
      if (!isCurrentAuthority()) return;
      const cell = getCell(event);
      if (!cell) return;
      event.preventDefault();
      const targetUserId = normalizeUserId(this._viewUserId) || game.user.id;
      const payload = {
        x: cell.x, y: cell.y,
        material: this._material || MATERIALS[0].id,
        action: "close",
        targetUserId,
        scope: this._gmProgressScope === "all" ? "all" : "selected"
      };
      try {
        const state = await enqueueProgressCellChange(payload, game.user);
        this.constructor.updateSharedState(state);
        this._draw(canvas);
        this._updateLabels();
      } catch (error) {
        console.error("[Fantasy Forge] GM cell close failed.", error);
        ui.notifications.warn(error?.message || "Не удалось закрыть клетку.");
      }
    };

    canvas.onpointerdown = event => {
      const view = this.constructor.viewState.get(this);
      if (!view || event.isPrimary === false) return;
      const brushNavigationMode = isCurrentAuthority() &&
        (this._edit || this._progressBrushEnabled || this._generationPreviewVisible || this._gmToolTestEnabled);
      if (event.button === 2 && brushNavigationMode) {
        event.preventDefault();
        view.pointerId = event.pointerId;
        view.dragging = true;
        view.rightButtonPan = true;
        view.startX = event.clientX;
        view.startY = event.clientY;
        view.originX = view.ox;
        view.originY = view.oy;
        view.pan = false;
        canvas.classList.add("ff-is-dragging");
        try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
        recordForgeDiagnostic("canvas_pan_started", {
          pointerType: event.pointerType || "mouse",
          button: "right",
          brushMode: this._generationPreviewVisible ? "generation-preview" :
            this._gmToolTestEnabled ? "tool-test" : this._edit ? "color" : "progress",
          materialId: this._material || MATERIALS[0].id,
          zoom: view.zoom
        }, "DEBUG");
        return;
      }
      if (event.button !== 0) return;
      if (this._generationPreviewVisible && this._generationPreviewBrushEnabled) {
        const cell = getCell(event);
        if (!cell) return;
        event.preventDefault();
        view.pointerId = event.pointerId;
        view.previewPainting = true;
        try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
        this._beginGenerationPreviewStroke(cell.x, cell.y);
        return;
      }
      if (isCurrentAuthority() && this._gmToolTestEnabled) {
        const cell = getCell(event);
        if (!cell) return;
        event.preventDefault();
        this._gmToolTestCenter = cell;
        this._drawGMToolTestOverlay();
        return;
      }
      if (isCurrentAuthority() && this._edit && this._gmRevealAll) {
        const cell = getCell(event);
        if (!cell) return;
        event.preventDefault();
        view.pointerId = event.pointerId;
        view.brushPainting = true;
        try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
        this._beginBrushStroke(cell.x, cell.y);
        return;
      }
      if (isCurrentAuthority() && this._progressBrushEnabled && !this._gmRevealAll) {
        const cell = getCell(event);
        if (!cell) return;
        event.preventDefault();
        view.pointerId = event.pointerId;
        view.progressPainting = true;
        try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
        this._beginProgressStroke(cell.x, cell.y);
        return;
      }
      event.preventDefault();
      view.pointerId = event.pointerId;
      view.dragging = true;
      view.startX = event.clientX;
      view.startY = event.clientY;
      view.originX = view.ox;
      view.originY = view.oy;
      view.pan = false;
      canvas.classList.add("ff-is-dragging");
      try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
      recordForgeDiagnostic("canvas_pan_started", {
        pointerType: event.pointerType || "unknown",
        materialId: this._material || MATERIALS[0].id,
        zoom: view.zoom
      }, "DEBUG");
    };

    canvas.onpointermove = event => {
      const view = this.constructor.viewState.get(this);
      if (!view) return;
      if (view.pointerId != null && event.pointerId !== view.pointerId) return;
      if (view.previewPainting && this._generationPreviewVisible && this._generationPreviewBrushEnabled) {
        const cell = getCell(event);
        if (cell) this._paintGenerationPreviewSegment(cell.x, cell.y);
        return;
      }
      if (view.brushPainting && isCurrentAuthority() && this._edit && this._gmRevealAll) {
        const cell = getCell(event);
        if (cell) this._paintBrushSegment(cell.x, cell.y);
        return;
      }
      if (view.progressPainting && isCurrentAuthority() && this._progressBrushEnabled) {
        const cell = getCell(event);
        if (cell) this._paintProgressSegment(cell.x, cell.y);
        return;
      }
      if (!view.dragging) {
        const cell = getCell(event);
        if (cell && isCurrentAuthority() && this._gmToolTestEnabled) {
          const previous = this._gmToolTestCenter;
          if (!previous || previous.x !== cell.x || previous.y !== cell.y) {
            this._gmToolTestCenter = cell;
            this._drawGMToolTestOverlay();
          }
          return;
        }
        if (cell) {
          const key = cell.x + "," + cell.y;
          const cells = isCurrentAuthority() && this._gmRevealAll
            ? (this._gmGridCache?.cells ?? {})
            : this._opened();
          const revealed = cells[key];
          const playerNames = isCurrentAuthority() && this._showPlayersOverlay
            ? (this._playerProgressOverlayDetails?.[key] ?? [])
            : [];
          const playerCount = playerNames.length;
          const playerLabel = playerCount ? "\nОткрыто у: " + playerNames.join(", ") : "";
          canvas.title = (revealed
            ? (revealed.colorName || "Цвет") + " · " + revealed.color
            : "Скрытая клетка") +
            (playerCount ? " · открыто у " + playerCount + " игроков" : "") +
            playerLabel + "\n(" + cell.x + ", " + cell.y + ")";
        }
        return;
      }
      const dx = event.clientX - view.startX;
      const dy = event.clientY - view.startY;
      if (!view.pan && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
        view.pan = true;
        recordForgeDiagnostic("canvas_pan_threshold_reached", {
          materialId: this._material || MATERIALS[0].id,
          dx: Math.round(dx), dy: Math.round(dy)
        }, "DEBUG");
      }
      if (view.pan) {
        view.ox = view.originX + dx;
        view.oy = view.originY + dy;
        this._scheduleCameraDraw(canvas);
      }
    };

    const stopPointer = event => {
      const view = this.constructor.viewState.get(this);
      if (!view) return;
      if (event?.pointerId != null && view.pointerId != null && event.pointerId !== view.pointerId) return;
      const completedPan = Boolean(view.dragging && view.pan);
      const finalX = view.ox, finalY = view.oy;
      const wasPointerUp = event?.type === "pointerup";
      view.dragging = false;
      view.rightButtonPan = false;
      view.pointerId = null;
      if (!wasPointerUp) view.pan = false;
      canvas.classList.remove("ff-is-dragging");
      if (view.previewPainting) {
        view.previewPainting = false;
        this._finishGenerationPreviewStroke();
      }
      if (view.brushPainting) {
        view.brushPainting = false;
        this._finishBrushStroke();
      }
      if (view.progressPainting) {
        view.progressPainting = false;
        this._finishProgressStroke();
      }
      if (completedPan) {
        if (wasPointerUp) {
          this._suppressNextCanvasClick = true;
          if (this._suppressCanvasClickTimer) window.clearTimeout(this._suppressCanvasClickTimer);
          this._suppressCanvasClickTimer = window.setTimeout(() => {
            this._suppressCanvasClickTimer = null;
            this._suppressNextCanvasClick = false;
          }, 0);
        }
        this._persistCamera();
        recordForgeDiagnostic("canvas_pan_completed", {
          materialId: this._material || MATERIALS[0].id,
          zoom: view.zoom, ox: Math.round(finalX), oy: Math.round(finalY)
        });
      }
      try {
        if (event?.pointerId != null && canvas.hasPointerCapture?.(event.pointerId)) {
          canvas.releasePointerCapture(event.pointerId);
        }
      } catch (_) {}
    };
    canvas.onpointerup = stopPointer;
    canvas.onpointercancel = stopPointer;
    canvas.onlostpointercapture = stopPointer;

    canvas.onclick = async event => {
      const view = this.constructor.viewState.get(this);
      if (this._generationPreviewVisible || this._gmToolTestEnabled) return;
      if (view?.brushPainting || view?.progressPainting || view?.previewPainting) return;
      if (isCurrentAuthority() && this._progressBrushEnabled) return;
      if (this._suppressNextCanvasClick) {
        this._suppressNextCanvasClick = false;
        if (this._suppressCanvasClickTimer) window.clearTimeout(this._suppressCanvasClickTimer);
        this._suppressCanvasClickTimer = null;
        return;
      }
      if (view?.pan) { view.pan = false; return; }
      const cell = getCell(event);
      if (!cell) return;
      const payload = {
        x: cell.x, y: cell.y,
        material: this._material || MATERIALS[0].id
      };
      if (game.user?.isGM) {
        payload.targetUserId = normalizeUserId(this._viewUserId) || game.user.id;
        payload.scope = this._gmProgressScope === "all" || game.settings.get(MODULE_ID, GM_OPEN_SCOPE_KEY) === "all"
          ? "all" : "selected";
      }
      const clientFootprint = game.user?.isGM
        ? [cell.y * GRID_SIZE + cell.x]
        : buildPlayerRevealIndices(getForgeCraftingData(), game.user.id, cell.x, cell.y).indices;
      if (shouldIgnoreRevealClick({
        isActiveGM: isCurrentAuthority(),
        privateGridVisible: this._gmRevealAll,
        brushMode: this._edit,
        publicState: this.constructor.sharedState,
        materialId: payload.material,
        x: payload.x,
        y: payload.y,
        indices: clientFootprint
      })) return;

      const revealStartedAt = Date.now();
      recordForgeDiagnostic("reveal_request_started", {
        materialId: payload.material, x: cell.x, y: cell.y,
        requesterIsGM: Boolean(game.user?.isGM),
        targetUserId: payload.targetUserId || game.user?.id
      });
      try {
        let state;
        if (isCurrentAuthority()) {
          await ensurePrivateGrid();
          state = await enqueueReveal(payload, game.user);
        } else {
          const gm = getActiveGM();
          if (!gm?.active) throw new Error("Нет активного GM.");
          state = await gm.query(QUERY_REVEAL, payload, { timeout: 15000 });
        }
        this.constructor.updateSharedState(state);
        const changedCells = clientFootprint.map(index => ({
          x: index % GRID_SIZE,
          y: Math.floor(index / GRID_SIZE)
        })).map(coordinate =>
          state?.openedByMaterial?.[payload.material]?.[coordinate.x + "," + coordinate.y]
        ).filter(Boolean);
        if (changedCells.length) this._drawCells(changedCells);
        else this._draw(canvas);
        this._updateLabels();
        recordForgeDiagnostic("reveal_request_completed", {
          materialId: payload.material, elapsedMs: Date.now() - revealStartedAt,
          revision: state?.revision ?? null,
          openedCellsInMaterial: Object.keys(state?.openedByMaterial?.[payload.material] ?? {}).length
        });
        emitForgeUIFeedback("cell-revealed", { action: "cell-reveal" });
      } catch (error) {
        recordForgeDiagnostic("reveal_request_failed", {
          materialId: payload.material, elapsedMs: Date.now() - revealStartedAt,
          message: error?.message || String(error)
        }, "ERROR");
        console.error("[Fantasy Forge] Cell reveal failed.", error);
        ui.notifications.warn(error?.message || "GM не подтвердил раскрытие клетки.");
      }
    };
  }

  _bindSceneLayerHost() {
    const host = this.element?.querySelector?.("#ff-scene-layers");
    if (!host || this._ffSceneLayerHost === host) return;
    this._ffSceneLayerHost = host;
    const layers = {
      host,
      image: host.querySelector('[data-ff-layer="image"]'),
      material: host.querySelector('[data-ff-layer="material-mask"]'),
      effects: host.querySelector('[data-ff-layer="effects"]'),
      overlays: host.querySelector('[data-ff-layer="overlays"]'),
      boardOverlay: host.querySelector("#ff-board-overlay")
    };
    try {
      Hooks.callAll("fantasyForge.sceneLayersReady", { app: this, ...layers });
      recordForgeDiagnostic("scene_layers_mounted", {
        layerIds: ["image", "material-mask", "effects", "overlays"],
        extensionHook: "fantasyForge.sceneLayersReady"
      });
    } catch (error) {
      recordForgeDiagnostic("scene_layer_hook_failed", { message: error?.message || String(error) }, "WARN");
    }
  }

  _applyWorkspaceTabPresentation(tabId, group, navElement = null) {
    const root = this.element?.querySelector?.(".forge-grid-shell");
    if (!root || !tabId || !group) return false;

    const panels = Array.from(root.querySelectorAll?.(".ff-tab-panel[data-group][data-tab]") ?? [])
      .filter(panel => panel.dataset?.group === group);
    const activePanel = panels.find(panel => panel.dataset?.tab === tabId);
    const nav = navElement || root.querySelector?.(".ff-tab-nav");
    this._generationPreviewTabActive = tabId === "design";
    const navItems = Array.from(nav?.querySelectorAll?.(".item[data-tab]") ?? []);
    const availableTabs = new Set(panels.map(panel => panel.dataset.tab));

    // Do not leave dead navigation links visible when a role has no matching panel.
    for (const item of navItems) {
      const available = availableTabs.has(item.dataset?.tab);
      item.hidden = !available;
      item.setAttribute?.("aria-disabled", String(!available));
    }
    if (!activePanel) {
      recordForgeDiagnostic("ui_workspace_tab_panel_missing", { group, tab: tabId }, "WARN");
      return false;
    }

    nav?.setAttribute?.("role", "tablist");
    for (const item of navItems) {
      const isActive = item.dataset?.tab === tabId && availableTabs.has(tabId);
      item.classList?.toggle("active", isActive);
      item.setAttribute?.("role", "tab");
      item.setAttribute?.("aria-selected", String(isActive));
      item.setAttribute?.("tabindex", isActive ? "0" : "-1");
    }

    for (const panel of panels) {
      const isActive = panel === activePanel;
      panel.classList?.toggle("active", isActive);
      panel.hidden = !isActive;
      panel.setAttribute?.("role", "tabpanel");
      panel.setAttribute?.("aria-hidden", String(!isActive));
    }
    this._syncGenerationPreview();
    if (this._generationPreviewTabActive && this._generationPreviewEnabled) {
      this._renderGenerationPreview?.();
    }

    // ApplicationV2 owns the state object; keep its public tabGroups view aligned
    // with the panel classes, including the compatibility fallback below.
    try {
      if (!this.tabGroups || typeof this.tabGroups !== "object") this.tabGroups = {};
      this.tabGroups[group] = tabId;
    } catch (error) {
      recordForgeDiagnostic("ui_workspace_tab_state_sync_failed", {
        group, tab: tabId, message: error?.message || String(error)
      }, "WARN");
    }
    return true;
  }

  _bindWorkspaceFeedback() {
    const root = this.element?.querySelector?.(".forge-grid-shell");
    if (!root || this._ffFeedbackRoot === root) return;
    if (this._ffFeedbackRoot && this._ffFeedbackHandler) {
      this._ffFeedbackRoot.removeEventListener("click", this._ffFeedbackHandler, true);
    }
    this._ffFeedbackRoot = root;

    const nav = root.querySelector?.(".ff-tab-nav");
    const group = nav?.dataset?.group || "workspace";
    const initialTab = this.tabGroups?.[group] || this.constructor.TABS?.[group]?.initial || "grid";
    this._applyWorkspaceTabPresentation(initialTab, group, nav);

    this._ffFeedbackHandler = event => {
      const tabTarget = event.target?.closest?.(".ff-tab-nav .item[data-tab]");
      const target = tabTarget || event.target?.closest?.("button, [role='button']");
      if (!target || !root.contains(target)) return;

      const isTab = Boolean(tabTarget);
      const type = isTab ? "tab" : (target.dataset.ffFeedback || "action");
      const action = target.dataset.ffAction || target.id || target.dataset.tab || target.getAttribute?.("aria-label") || "";
      emitForgeUIFeedback(type, { action });
      if (!isTab) return;

      const tabId = String(tabTarget.dataset?.tab || "");
      const tabNav = tabTarget.closest?.(".ff-tab-nav") || nav;
      const tabGroup = tabNav?.dataset?.group || group;
      recordForgeDiagnostic("ui_workspace_tab_clicked", { tab: tabId, group: tabGroup });

      // This workspace uses a persistent canvas and role-dependent nested panels.
      // Route clicks exclusively through the explicit panel map; Foundry's delegated
      // selector cannot resolve these nested elements in this ApplicationV2 markup.
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
      const applied = this._applyWorkspaceTabPresentation(tabId, tabGroup, tabNav);
      recordForgeDiagnostic(applied ? "ui_workspace_tab_changed" : "ui_workspace_tab_unavailable", {
        tab: tabId,
        group: tabGroup,
        activeTab: this.tabGroups?.[tabGroup] ?? null,
        nativeChangeInvoked: false,
        panelVisible: applied
      }, applied ? "INFO" : "WARN");
    };
    root.addEventListener("click", this._ffFeedbackHandler, true);
  }

  _persistCamera(immediate = false) {
    const view = this.constructor.viewState.get(this);
    if (!view) return Promise.resolve(false);
    const state = normalizeCameraState(view);
    if (this._cameraPersistTimer) {
      window.clearTimeout(this._cameraPersistTimer);
      this._cameraPersistTimer = null;
    }
    const save = () => game.settings.set(MODULE_ID, UI_CAMERA_KEY, state)
      .then(() => true)
      .catch(error => {
        recordForgeDiagnostic("camera_state_save_failed", { message: error?.message || String(error) }, "WARN");
        return false;
      });
    if (immediate) return save();
    this._cameraPersistTimer = window.setTimeout(() => {
      this._cameraPersistTimer = null;
      save();
    }, 250);
    return Promise.resolve(true);
  }

  _eventToGridCell(event, canvas, width, height, view) {
    const rect = canvas.parentElement?.getBoundingClientRect?.() || canvas.getBoundingClientRect();
    const geometry = this._getGridGeometry(width, height);
    const localX = event.clientX - rect.left;
    const localY = event.clientY - rect.top;
    const gridX = (localX - view.ox - geometry.originX * view.zoom) / (view.zoom * geometry.cellSize);
    const gridY = (localY - view.oy - geometry.originY * view.zoom) / (view.zoom * geometry.cellSize);
    if (gridX < 0 || gridY < 0 || gridX >= GRID_SIZE || gridY >= GRID_SIZE) return null;
    return { x: Math.floor(gridX), y: Math.floor(gridY) };
  }

  _beginProgressStroke(x, y) {
    if (!isCurrentAuthority() || !this._progressBrushEnabled || this._gmRevealAll) return;
    const materialId = this._material || MATERIALS[0].id;
    const targetUserId = normalizeUserId(this._viewUserId) || game.user.id;
    const scope = this._gmProgressScope === "all" ? "all" : "selected";
    this._progressStroke = {
      targetUserId,
      scope,
      materialId,
      action: this._progressBrushAction === "close" ? "close" : "open",
      brushSize: Number(this.element.querySelector("#forge-brush-size")?.value || 1),
      indices: new Set(),
      draftOpened: { ...this._opened() },
      last: null
    };
    this._paintProgressSegment(x, y);
  }

  _paintProgressSegment(x, y) {
    const stroke = this._progressStroke;
    if (!stroke) return;
    const size = clampNumber(stroke.brushSize, 1, 1, 15, 1);
    const changedCells = [];
    const paintAt = (centerX, centerY) => {
      const start = -Math.floor((size - 1) / 2);
      for (let dy = 0; dy < size; dy++) {
        for (let dx = 0; dx < size; dx++) {
          const cx = centerX + start + dx, cy = centerY + start + dy;
          if (cx < 0 || cy < 0 || cx >= GRID_SIZE || cy >= GRID_SIZE) continue;
          const index = cy * GRID_SIZE + cx;
          stroke.indices.add(index);
          const key = cx + "," + cy;
          if (stroke.action === "open") {
            const cell = getCellFromPrivateMap(privateGridCache, stroke.materialId, cx, cy);
            if (cell) {
              stroke.draftOpened[key] = cell;
              changedCells.push(cell);
            }
          } else {
            delete stroke.draftOpened[key];
            changedCells.push({ x: cx, y: cy, closed: true });
          }
        }
      }
    };

    if (!stroke.last) {
      paintAt(x, y);
    } else {
      const dx = x - stroke.last.x, dy = y - stroke.last.y;
      const steps = Math.max(Math.abs(dx), Math.abs(dy));
      for (let step = 1; step <= Math.max(1, steps); step++) {
        paintAt(
          Math.round(stroke.last.x + dx * step / Math.max(1, steps)),
          Math.round(stroke.last.y + dy * step / Math.max(1, steps))
        );
      }
    }
    stroke.last = { x, y };
    this._drawCells(changedCells);
    this._updateLabels();
  }

  async _finishProgressStroke() {
    const stroke = this._progressStroke;
    if (!stroke) return;
    this._progressStroke = null;
    if (!stroke.indices.size) return;
    try {
      const state = await enqueueProgressOperation(() =>
        saveUserProgressCells(stroke.targetUserId, stroke.materialId, [...stroke.indices], stroke.action, stroke.scope)
      );
      this.constructor.updateSharedState(state);
      this._draw(this.element.querySelector("#forge-grid-canvas"));
      this._updateLabels();
    } catch (error) {
      console.error("[Fantasy Forge] Progress brush save failed.", error);
      ui.notifications.error(error?.message || "Не удалось сохранить кисть прогресса.");
      const map = await ensurePrivateGrid().catch(() => privateGridCache);
      if (map) this.constructor.updateSharedState(buildUserProgressView(map, this._viewUserId || game.user.id));
      this._draw(this.element.querySelector("#forge-grid-canvas"));
      this._updateLabels();
    }
  }

  _beginBrushStroke(x, y) {
    if (!isCurrentAuthority() || !this._gmRevealAll || !this._edit || !privateGridCache) return;
    const materialId = this._material || MATERIALS[0].id;
    const palette = getMaterialPalette(privateGridCache, materialId);
    const generation = getMaterialGeneration(privateGridCache, materialId);
    const seed = getMaterialSeed(privateGridCache, materialId);
    const resolver = createPatchColorResolver(seed, materialId, { ...generation, palette });

    this._brushStroke = {
      map: foundry.utils.deepClone(privateGridCache),
      materialId,
      seed,
      definitionSignature: JSON.stringify({ seed, generation, palette }),
      colorIndex: Number(this._brushColorIndex ?? 0),
      brushSize: Number(this.element.querySelector("#forge-brush-size").value || 1),
      palette,
      resolver,
      changed: new Set(),
      last: null
    };
    if (this._gmGridCache && this._gmGridCache.materialId === materialId) {
      this._gmGridCache.map = this._brushStroke.map;
    }
    this._paintBrushSegment(x, y);
  }

  _paintBrushSegment(x, y) {
    const stroke = this._brushStroke;
    if (!stroke) return;
    const size = clampNumber(stroke.brushSize, 1, 1, 15, 1);
    const changedCells = [];
    const paintAt = (centerX, centerY) => {
      const previousMap = stroke.map;
      stroke.map = applyBrushStamp(
        stroke.map, stroke.materialId, centerX, centerY, size, stroke.colorIndex, stroke.resolver, stroke.palette
      );
      const start = -Math.floor((size - 1) / 2);
      const cache = this._gmGridCache;
      for (let dy = 0; dy < size; dy++) {
        for (let dx = 0; dx < size; dx++) {
          const cx = centerX + start + dx, cy = centerY + start + dy;
          if (cx >= 0 && cy >= 0 && cx < GRID_SIZE && cy < GRID_SIZE) {
            const key = cx + "," + cy;
            stroke.changed.add(key);
            const cell = getCellFromPrivateMap(
              stroke.map, stroke.materialId, cx, cy, stroke.resolver, stroke.palette
            );
            if (!cell) continue;
            if (cache && cache.map === previousMap && cache.materialId === stroke.materialId) {
              cache.cells[key] = cell;
            }
            changedCells.push(cell);
          }
        }
      }
      if (cache && cache.map === previousMap) cache.map = stroke.map;
    };

    if (!stroke.last) {
      paintAt(x, y);
    } else {
      const dx = x - stroke.last.x, dy = y - stroke.last.y;
      const steps = Math.max(Math.abs(dx), Math.abs(dy));
      for (let step = 1; step <= Math.max(1, steps); step++) {
        paintAt(
          Math.round(stroke.last.x + dx * step / Math.max(1, steps)),
          Math.round(stroke.last.y + dy * step / Math.max(1, steps))
        );
      }
    }
    stroke.last = { x, y };
    this._drawCells(changedCells);
  }

  async _finishBrushStroke() {
    const stroke = this._brushStroke;
    if (!stroke) return;
    this._brushStroke = null;
    if (!stroke.changed.size) return;
    try {
      const nextMap = await enqueueProgressOperation(async () => {
        const latest = await ensurePrivateGrid();
        const latestDefinition = JSON.stringify({
          seed: getMaterialSeed(latest, stroke.materialId),
          generation: getMaterialGeneration(latest, stroke.materialId),
          palette: getMaterialPalette(latest, stroke.materialId)
        });
        if (latestDefinition !== stroke.definitionSignature) {
          throw new Error("Сетка изменилась во время рисования. Повтори мазок на актуальной сетке.");
        }
        // Merge only this material's brush overrides into the latest private map.
        // Player progress and individual colour names must never be overwritten.
        const merged = normalizePrivateMap({
          ...latest,
          overridesByMaterial: {
            ...latest.overridesByMaterial,
            [stroke.materialId]: stroke.map.overridesByMaterial?.[stroke.materialId] ?? {}
          }
        }, getMaterialSeed(latest, stroke.materialId));
        await persistPrivateMap(merged);
        return merged;
      });
      this._gmGridCache = null;
      this._refreshBrushPalette?.();
      this.constructor.updateSharedState(getStoredPublicState(this._viewUserId || game.user.id, nextMap));
      broadcastGridChanged();
      this._draw(this.element.querySelector("#forge-grid-canvas"));
      ui.notifications.info("Рисунок кистью сохранён в приватной сетке GM.");
    } catch (error) {
      console.error("[Fantasy Forge] Brush stroke save failed.", error);
      ui.notifications.error(error?.message || "Не удалось сохранить рисунок кистью.");
      this._draw(this.element.querySelector("#forge-grid-canvas"));
    }
  }

  async _loadCellIntoEditor(x, y) {
    const editor = this.element.querySelector("#forge-gm-editor");
    if (!editor) return;
    try {
      const materialId = this._material || MATERIALS[0].id;
      const map = await ensurePrivateGrid();
      const cell = getCellFromPrivateMap(map, materialId, x, y);
      if (!cell) return;
      editor.querySelector("#forge-cell-x").value = x;
      editor.querySelector("#forge-cell-y").value = y;
      editor.querySelector("#forge-cell-color").value = safeColor(cell.color);
      editor.querySelector("#forge-cell-result").value = cell.result;
      this._item = cell.itemType;
      this.element.querySelector("#forge-item-select").value = this._item;
      this._updateLabels();
    } catch (error) { notifyPrivateGridError(error); }
  }

  _nav(canvas) {
    const view = this.constructor.viewState.get(this);
    const zoomIn = this.element.querySelector("[data-action='zoom-in']");
    const zoomOut = this.element.querySelector("[data-action='zoom-out']");
    const zoomReset = this.element.querySelector("[data-action='zoom-reset']");
    if (zoomIn) zoomIn.onclick = () => this._zoom(canvas, 1.25, canvas.clientWidth / 2, canvas.clientHeight / 2);
    if (zoomOut) zoomOut.onclick = () => this._zoom(canvas, 0.8, canvas.clientWidth / 2, canvas.clientHeight / 2);
    if (zoomReset) zoomReset.onclick = () => {
      view.zoom = 1; view.ox = 0; view.oy = 0;
      this._applyCameraTransform(canvas);
      this._persistCamera();
      recordForgeDiagnostic("camera_reset", { zoom: 1, ox: 0, oy: 0 });
    };
    canvas.onwheel = event => {
      event.preventDefault();
      // The canvas itself is compositor-transformed during camera motion.
      // Zoom anchors must therefore be measured against the stationary viewport,
      // not the already-scaled canvas bounding rectangle.
      const rect = canvas.parentElement?.getBoundingClientRect?.() || canvas.getBoundingClientRect();
      this._zoom(canvas, event.deltaY < 0 ? 1.15 : 0.87, event.clientX - rect.left, event.clientY - rect.top);
    };
  }
  _zoom(canvas, factor, centerX, centerY) {
    const view = this.constructor.viewState.get(this);
    const oldZoom = view.zoom;
    const nextZoom = Math.min(24, Math.max(1, oldZoom * factor));
    const ratio = nextZoom / oldZoom;
    view.ox = centerX - (centerX - view.ox) * ratio;
    view.oy = centerY - (centerY - view.oy) * ratio;
    view.zoom = nextZoom;
    this._applyCameraTransform(canvas);
    this._persistCamera();
  }
}

class ForgePlayerProfileApp extends HandlebarsApplicationMixin(ApplicationV2) {
  constructor(userId, options = {}) {
    super({ ...options, id: "fantasy-forge-player-profile-" + String(userId || "unknown") });
    this.userId = normalizeUserId(userId);
  }
  static DEFAULT_OPTIONS = {
    id: "fantasy-forge-player-profile",
    window: { title: "Профиль кузнеца", resizable: true },
    position: { width: 520, height: 680 },
    classes: ["fantasy-forge", "fantasy-forge-profile"]
  };
  static PARTS = { main: { template: "modules/fantasy-forge/templates/profile.hbs" } };

  async _prepareContext(options = {}) {
    const base = typeof super._prepareContext === "function" ? await super._prepareContext(options) : {};
    const user = game.users?.get(this.userId);
    if (!user || user.isBanned) throw new Error("Профиль игрока недоступен.");
    if (!game.user?.isGM && user.id !== game.user?.id) {
      throw new Error("Игрок может просматривать только собственный профиль кузнеца.");
    }
    const data = getForgeCraftingData();
    const profile = getForgeCraftingProfile(data, user.id);
    const tool = data.tools.find(entry => entry.id === profile.toolId) || data.tools[0];
    const stats = profile.stats;
    const materials = MATERIALS.map(material => ({
      id: material.id, label: material.label, count: stats.byMaterial[material.id] || 0
    }));
    const itemStats = ITEMS.map(item => ({
      id: item.id, label: item.label, count: stats.byItem[item.id] || 0
    })).filter(item => item.count > 0);
    const qualityLabels = {
      ordinary: "Обычное", good: "Хорошее", excellent: "Превосходное",
      masterwork: "Мастерское", legendary: "Легендарное"
    };
    const qualityStats = Object.entries(qualityLabels).map(([id, label]) => ({
      id, label, count: stats.byQuality[id] || 0
    })).filter(item => item.count > 0);
    const tools = data.tools.map(entry => ({
      id: entry.id, name: entry.name, selected: entry.id === profile.toolId
    }));
    const toolStats = data.tools.map(entry => ({
      id: entry.id, name: entry.name, count: stats.byTool[entry.id] || 0
    })).filter(entry => entry.count > 0);
    return {
      ...base,
      userId: user.id,
      userName: user.name || user.id,
      userInitial: String(user.name || user.id).slice(0, 1).toUpperCase(),
      isGM: isCurrentAuthority(),
      mastery: profile.mastery,
      toolId: tool.id,
      toolName: tool.name,
      tools,
      totalCrafts: stats.totalCrafts,
      successes: stats.successes,
      failures: stats.failures,
      successRate: stats.totalCrafts ? Math.round(stats.successes / stats.totalCrafts * 100) : 0,
      totalDurationMs: stats.totalDurationMs,
      totalDurationLabel: (stats.totalDurationMs / 1000).toFixed(1) + " с",
      averageDurationLabel: stats.totalCrafts
        ? (stats.totalDurationMs / stats.totalCrafts / 1000).toFixed(1) + " с"
        : "—",
      lastCraftAt: stats.lastCraftAt ? new Date(stats.lastCraftAt).toLocaleString() : "Пока нет ковок",
      materials,
      itemStats,
      qualityStats,
      toolStats,
      recentEvents: [...stats.recentEvents].reverse().map(event => ({
        ...event,
        isSuccess: event.outcome === "success",
        materialLabel: getMaterial(event.materialId)?.label || event.materialId,
        itemLabel: ITEMS.find(item => item.id === event.itemType)?.label || event.itemType,
        outcomeLabel: event.outcome === "success" ? "Успех" : "Неудача",
        qualityLabel: qualityLabels[event.quality] || "—",
        toolLabel: event.toolName || data.tools.find(tool => tool.id === event.toolId)?.name || event.toolId,
        dateLabel: event.at ? new Date(event.at).toLocaleString() : "—",
        durationLabel: event.durationMs ? (event.durationMs / 1000).toFixed(1) + " с" : "—"
      }))
    };
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const masteryInput = this.element?.querySelector?.("#forge-profile-mastery");
    const masteryOutput = this.element?.querySelector?.(".ff-profile-controls output");
    masteryInput?.addEventListener?.("input", () => {
      if (masteryOutput) masteryOutput.textContent = masteryInput.value + " / 10";
    });
    const save = this.element?.querySelector?.("#forge-profile-save");
    if (!save || !isCurrentAuthority()) return;
    save.onclick = async () => {
      try {
        const mastery = Number(this.element.querySelector("#forge-profile-mastery")?.value || 1);
        const toolId = this.element.querySelector("#forge-profile-tool")?.value || DEFAULT_FORGE_TOOL.id;
        await updateForgeCraftingProfile(this.userId, { mastery, toolId });
        ui.notifications.info("Профиль кузнеца сохранён.");
        await this.render({ force: true });
      } catch (error) {
        console.error("[Fantasy Forge] Could not update crafting profile.", error);
        ui.notifications.error(error?.message || "Не удалось сохранить профиль кузнеца.");
      }
    };
  }
}

window.FantasyForge = {
  MODULE_ID,
  ForgeGridApp,
  grid: {
    size: GRID_SIZE, hashIndex, getPatchColorIndex, createPatchColorResolver, normalizeGenerationSettings,
    GENERATION_DEFAULTS, GENERATION_PROFILES, renderPatternPreview, getSquareGridGeometry,
    normalizeMaterialPalette, getPalettePageBounds, getMaterialPalette, getMaterialSeed, getMaterialGeneration,
    generateCell, normalizeCell, normalizePrivateMap, sanitizePublicState,
    getCellFromPrivateMap, buildPrivateGridSnapshot, applyBrushStamp,
    normalizePatternLibrary, savePatternToLibrary, applyLibraryPatternToMaterial, deletePatternFromLibrary,
    normalizeColorName, normalizeMaterialColorNames, getMaterialColorName, getMaterialColorNames, setMaterialColorName,
    normalizeUserId, normalizeProgressIndices, normalizeProgressByUser,
    countUserProgressCells, countAllProgressCells, setUserProgressCells, setProgressForUsers,
    buildPlayersProgressOverlay, buildPlayersProgressDetails, copyUserProgress,
    resetUserProgressForMaterial, migrateLegacySharedProgress, buildUserProgressView,
    replaceMaterialGrid, sameMaterialGridDefinition, applyGenerationPreviewOverrides,
    rebuildOpenedCellsForMaterial, getUsedPaletteIndices,
    countOpenedCells, isCellAlreadyOpened, shouldIgnoreRevealClick,
    buildPublicStateAfterSeedChange, buildPublicStateAfterMaterialSeedChange,
    normalizeToolPattern, normalizeForgeTools, normalizeForgeStats, normalizeForgeCraftingData,
    getForgeCraftingProfile, scaleForgeToolPattern, buildForgeCraftingEvent, buildPlayerRevealIndices
  },
  crafting: {
    recordEvent: recordForgeCraftingEvent,
    getData: getForgeCraftingData,
    getProfile: userId => getForgeCraftingProfile(getForgeCraftingData(), userId),
    scaleToolPattern: (toolId, mastery) => {
      const data = getForgeCraftingData();
      const tool = data.tools.find(entry => entry.id === toolId) || data.tools[0];
      return scaleForgeToolPattern(tool.pattern, mastery);
    },
    getToolFootprint: userId => {
      const data = getForgeCraftingData();
      const profile = getForgeCraftingProfile(data, userId);
      const tool = data.tools.find(entry => entry.id === profile.toolId) || data.tools[0];
      return scaleForgeToolPattern(tool.pattern, profile.mastery);
    },
    setProfile: updateForgeCraftingProfile
  },
  ui: {
    themes: [...UI_THEMES],
    normalizeCameraState,
    isForgeGridApplication,
    feedbackHook: "fantasyForge.uiFeedback",
    sceneLayers: ["image", "material-mask", "effects", "overlays"],
    sceneLayersReadyHook: "fantasyForge.sceneLayersReady",
    sceneCameraUpdatedHook: "fantasyForge.sceneCameraUpdated"
  },
  diagnostics: {
    redactDiagnosticString, serializeDiagnosticValue, buildDiagnosticsBundle,
    getDiagnosticEntriesForExport, collectWorldDiagnosticsBundle, saveDiagnosticsPayload,
    downloadDiagnosticsBundle, recordForgeDiagnostic,
    get entryCount() { return diagnosticsBuffer.length; }
  }
};
