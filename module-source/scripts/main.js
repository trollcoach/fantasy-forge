const MODULE_ID = "fantasy-forge";
const SOCKET = `module.${MODULE_ID}`;
const STATE_KEY = "sharedGridState";
const SEED_KEY = "gmPrivateGridSeed";
const MAP_KEY = "gmPrivateGridData";
const GRID_SIZE = 100;
const GRID_CELLS = GRID_SIZE * GRID_SIZE;
const PRIVATE_SCHEMA_VERSION = 2;
const QUERY_STATE = `${MODULE_ID}.getGridState`;
const QUERY_REVEAL = `${MODULE_ID}.revealCell`;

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
let privateGridCache = null;
let privateGridPromise = null;
let privateGridErrorNotified = false;
let publicRefreshPromise = null;
let publicRefreshTimer = null;
let socketBound = false;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function getMaterial(id) { return MATERIALS.find(m => m.id === id) ?? null; }
function isValidItemType(id) { return ITEMS.some(item => item.id === id); }
function safeColor(value, fallback = "#7f858c") {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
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
    patchScale: clampNumber(raw.patchScale, GENERATION_DEFAULTS.patchScale, 8, 36, 1),
    edgeRoughness: clampNumber(raw.edgeRoughness, GENERATION_DEFAULTS.edgeRoughness, 0, 12, 0.5),
    edgeDetail: clampNumber(raw.edgeDetail, GENERATION_DEFAULTS.edgeDetail, 0, 8, 0.5),
    detailScale: clampNumber(raw.detailScale, GENERATION_DEFAULTS.detailScale, 4, 20, 1),
    stretch: clampNumber(raw.stretch, GENERATION_DEFAULTS.stretch, 1, 3, 0.1),
    colorCount: Math.round(clampNumber(raw.colorCount, GENERATION_DEFAULTS.colorCount, 2, 4, 1))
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

function renderPatternPreview(canvas, seed, materialId, rawSettings) {
  if (!canvas || !getMaterial(materialId)) return null;
  const settings = normalizeGenerationSettings(rawSettings);
  const material = getMaterial(materialId);
  const cssSize = Math.max(180, Math.min(360, canvas.clientWidth || 300));
  const dpr = Math.max(1, window.devicePixelRatio || 1);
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
      const left = Math.round(x * pixelSize / GRID_SIZE);
      const right = Math.round((x + 1) * pixelSize / GRID_SIZE);
      context.fillStyle = material.palette[resolveColor(x, y)];
      context.fillRect(left, top, right - left, bottom - top);
    }
  }

  context.fillStyle = "rgba(255,255,255,.16)";
  for (let index = 0; index <= GRID_SIZE; index++) {
    const edge = Math.round(index * pixelSize / GRID_SIZE);
    context.fillRect(edge, 0, 1, pixelSize);
    context.fillRect(0, edge, pixelSize, 1);
  }
  return { seed, materialId, settings };
}

function generateCell(seed, materialId, x, y, generationSettings = GENERATION_DEFAULTS) {
  const material = getMaterial(materialId);
  if (!material || !Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) return null;
  const colorIndex = getPatchColorIndex(seed, material.id, x, y, generationSettings);
  const itemIndex = hashIndex(seed + ":item:" + material.id, x, y, ITEMS.length);
  const item = ITEMS[itemIndex];
  return { x, y, color: material.palette[colorIndex], result: material.label + ": " + item.label, itemType: item.id };
}
function normalizeCell(cell, materialId, x, y) {
  const material = getMaterial(materialId);
  if (!material || !isPlainObject(cell) || !Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) return null;
  return {
    x, y,
    color: safeColor(cell.color, material.palette[0]),
    result: String(cell.result ?? "").slice(0, 160),
    itemType: isValidItemType(cell.itemType) ? cell.itemType : ITEMS[0].id
  };
}
function normalizePrivateMap(rawMap, seed) {
  const normalized = {
    schemaVersion: PRIVATE_SCHEMA_VERSION,
    seed: normalizeSeed(seed),
    generation: normalizeGenerationSettings(rawMap?.generation),
    overridesByMaterial: Object.fromEntries(MATERIALS.map(m => [m.id, {}]))
  };
  if (!isPlainObject(rawMap)) return normalized;

  // New compact format: keep only manually edited cells.
  if (isPlainObject(rawMap.overridesByMaterial)) {
    for (const material of MATERIALS) {
      const source = rawMap.overridesByMaterial[material.id];
      if (!isPlainObject(source)) continue;
      for (const [key, value] of Object.entries(source)) {
        const match = /^(\d{1,3}),(\d{1,3})$/.exec(key);
        if (!match) continue;
        const x = Number(match[1]), y = Number(match[2]);
        const cell = normalizeCell(value, material.id, x, y);
        if (cell) normalized.overridesByMaterial[material.id][`${x},${y}`] = cell;
      }
    }
    return normalized;
  }

  // Migrate old full maps. Deterministic cells are regenerated from seed;
  // only manual overrides need to survive in persistent client storage.
  if (isPlainObject(rawMap.cellsByMaterial)) {
    for (const material of MATERIALS) {
      const source = rawMap.cellsByMaterial[material.id];
      if (!isPlainObject(source)) continue;
      for (const [key, value] of Object.entries(source)) {
        if (!isPlainObject(value) || value.manual !== true) continue;
        const match = /^(\d{1,3}),(\d{1,3})$/.exec(key);
        if (!match) continue;
        const x = Number(match[1]), y = Number(match[2]);
        const cell = normalizeCell(value, material.id, x, y);
        if (cell) normalized.overridesByMaterial[material.id][`${x},${y}`] = cell;
      }
    }
  }
  return normalized;
}
function sanitizePublicState(rawState) {
  const state = isPlainObject(rawState) ? rawState : {};
  const result = {
    schemaVersion: 2,
    revision: Number.isSafeInteger(state.revision) && state.revision >= 0 ? state.revision : 0,
    openedByMaterial: Object.fromEntries(MATERIALS.map(m => [m.id, {}]))
  };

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

function getCellFromPrivateMap(privateMap, materialId, x, y) {
  if (!privateMap || !getMaterial(materialId) || !Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) return null;
  const key = `${x},${y}`;
  const override = privateMap.overridesByMaterial?.[materialId]?.[key];
  return override ? normalizeCell(override, materialId, x, y) :
    generateCell(privateMap.seed, materialId, x, y, privateMap.generation);
}
function isCurrentAuthority() {
  const activeGM = game.users?.activeGM;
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
function getStoredPublicState() {
  return sanitizePublicState(game.settings.get(MODULE_ID, STATE_KEY));
}

async function ensurePrivateGrid() {
  assertCurrentAuthority();
  if (privateGridCache?.seed) return privateGridCache;
  if (privateGridPromise) return privateGridPromise;

  privateGridPromise = (async () => {
    const rawMap = game.settings.get(MODULE_ID, MAP_KEY);
    const savedSeed = normalizeSeed(game.settings.get(MODULE_ID, SEED_KEY));
    const mapSeed = normalizeSeed(rawMap?.seed);
    const publicState = getStoredPublicState();
    const publicHasReveals = countOpenedCells(publicState) > 0;
    const hasLegacyMap = isPlainObject(rawMap?.cellsByMaterial);
    const hasCompactMap = isPlainObject(rawMap?.overridesByMaterial);

    // Never invent a replacement hidden grid when public discoveries exist but
    // this active GM client has lost the private seed.
    if (!mapSeed && !savedSeed && publicHasReveals) {
      throw new Error(
        "Приватная карта кузницы не найдена на этом клиенте GM. " +
        "Скрытые клетки не будут пересозданы, чтобы не смешивать старую и новую сетки."
      );
    }

    const seed = mapSeed || savedSeed || normalizeSeed(makeSeed());
    const migrated = normalizePrivateMap(rawMap, seed);
    if (JSON.stringify(rawMap ?? {}) !== JSON.stringify(migrated)) {
      await game.settings.set(MODULE_ID, MAP_KEY, migrated);
    }
    if (savedSeed !== seed) await game.settings.set(MODULE_ID, SEED_KEY, seed);
    privateGridCache = migrated;
    return privateGridCache;
  })();

  try { return await privateGridPromise; }
  finally { privateGridPromise = null; }
}
async function requestPublicStateFromGM() {
  const gm = game.users?.activeGM;
  if (!gm?.active) throw new Error("Нет подключённого активного GM.");
  return sanitizePublicState(await gm.query(QUERY_STATE, {}, { timeout: 10000 }));
}
async function refreshPublicState() {
  if (isCurrentAuthority()) {
    const state = getStoredPublicState();
    ForgeGridApp.updateSharedState(state);
    return state;
  }
  if (publicRefreshPromise) return publicRefreshPromise;
  publicRefreshPromise = (async () => {
    const state = await requestPublicStateFromGM();
    ForgeGridApp.updateSharedState(state);
    return state;
  })();
  try { return await publicRefreshPromise; }
  finally { publicRefreshPromise = null; }
}
function schedulePublicStateRefresh() {
  if (publicRefreshTimer) return;
  publicRefreshTimer = window.setTimeout(async () => {
    publicRefreshTimer = null;
    try { await refreshPublicState(); }
    catch (error) { console.debug("[Fantasy Forge] Shared-state refresh failed.", error); }
  }, 180);
}
function broadcastGridChanged() {
  // Socket carries only an invalidation notice; state always comes from active GM.
  game.socket?.emit(SOCKET, { type: "grid-updated" });
}

async function revealCellNow(payload, requester) {
  assertCurrentAuthority();
  const user = assertValidRequester(requester);
  if (!isPlainObject(payload)) throw new Error("Некорректный запрос раскрытия клетки.");

  const x = Number(payload.x), y = Number(payload.y);
  const materialId = getMaterial(payload.material)?.id;
  if (!materialId || !Number.isInteger(x) || !Number.isInteger(y) ||
      x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) {
    throw new Error("Координаты клетки или материал недопустимы.");
  }

  const state = getStoredPublicState();
  const key = `${x},${y}`;
  if (state.openedByMaterial[materialId][key]) return state;

  const privateMap = await ensurePrivateGrid();
  const cell = getCellFromPrivateMap(privateMap, materialId, x, y);
  if (!cell) throw new Error("Не удалось получить результат клетки.");

  state.openedByMaterial[materialId][key] = cell;
  state.revision += 1;
  await game.settings.set(MODULE_ID, STATE_KEY, state);
  ForgeGridApp.updateSharedState(state);
  broadcastGridChanged();

  console.debug("[Fantasy Forge] Cell revealed.", {
    x, y, material: materialId, requester: user.id, revision: state.revision
  });
  return state;
}
function enqueueReveal(payload, requester) {
  const operation = revealQueue.then(() => revealCellNow(payload, requester));
  revealQueue = operation.catch(error => {
    console.warn("[Fantasy Forge] Reveal request rejected.", error);
  });
  return operation;
}

function registerQueries() {
  if (CONFIG.queries[QUERY_STATE] || CONFIG.queries[QUERY_REVEAL]) {
    console.error("[Fantasy Forge] Query name already registered; refusing to overwrite.");
    return;
  }
  CONFIG.queries[QUERY_STATE] = async (_payload, queryOptions, querySender) => {
    assertCurrentAuthority();
    assertValidRequester(resolveQuerySender(queryOptions, querySender));
    return getStoredPublicState();
  };
  CONFIG.queries[QUERY_REVEAL] = async (payload, queryOptions, querySender) => {
    assertCurrentAuthority();
    const requester = assertValidRequester(resolveQuerySender(queryOptions, querySender));
    return enqueueReveal(payload, requester);
  };
}

Hooks.once("init", () => {
  game.settings.register(MODULE_ID, STATE_KEY, {
    name: "Публичные раскрытые клетки", scope: "world", config: false,
    type: Object, default: { schemaVersion: 2, revision: 0, openedByMaterial: {} }
  });
  game.settings.register(MODULE_ID, SEED_KEY, {
    name: "Секретный seed (GM)", scope: "client", config: false, type: String, default: ""
  });
  game.settings.register(MODULE_ID, MAP_KEY, {
    name: "Приватная карта GM", scope: "client", config: false, type: Object,
    default: { schemaVersion: PRIVATE_SCHEMA_VERSION, seed: "", overridesByMaterial: {} }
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
    schedulePublicStateRefresh();
  });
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
  static sharedState = { schemaVersion: 2, revision: 0, openedByMaterial: {} };
  static viewState = new WeakMap();
  static DEFAULT_OPTIONS = {
    id: "fantasy-forge-grid",
    window: { title: "Кузница — исследование сетки", resizable: true },
    position: { width: 980, height: 820 },
    classes: ["fantasy-forge"]
  };
  static PARTS = { main: { template: "modules/fantasy-forge/templates/grid.hbs" } };

  static updateSharedState(rawState) {
    this.sharedState = sanitizePublicState(rawState);
    for (const app of Object.values(ui.windows ?? {})) {
      if (!(app instanceof ForgeGridApp)) continue;
      const canvas = app.element?.querySelector("#forge-grid-canvas");
      if (canvas) { app._draw(canvas); app._updateLabels(); }
    }
  }

  async _prepareContext() {
    let privateMapAvailable = false;
    if (isCurrentAuthority()) {
      try {
        await ensurePrivateGrid();
        privateMapAvailable = true;
        this.constructor.updateSharedState(getStoredPublicState());
      } catch (error) {
        notifyPrivateGridError(error);
        this.constructor.updateSharedState(getStoredPublicState());
      }
    } else {
      try { await refreshPublicState(); }
      catch (error) { console.warn("[Fantasy Forge] Could not fetch shared state.", error); }
    }

    return {
      materials: MATERIALS, itemTypes: ITEMS,
      openedCount: Object.keys(this._opened()).length,
      isGM: Boolean(game.user?.isGM),
      isActiveGM: isCurrentAuthority(),
      privateMapAvailable
    };
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const canvas = this.element.querySelector("#forge-grid-canvas");
    if (!canvas) return;
    if (!this.constructor.viewState.has(this)) {
      this.constructor.viewState.set(this, { zoom: 1, ox: 0, oy: 0 });
    }

    const materialSelect = this.element.querySelector("#forge-material-select");
    const itemSelect = this.element.querySelector("#forge-item-select");
    if (materialSelect) {
      materialSelect.value = this._material || MATERIALS[0].id;
      materialSelect.onchange = () => {
        this._material = materialSelect.value;
        this._draw(canvas); this._updateLabels();
        this._scheduleGenerationPreview?.();
      };
    }
    if (itemSelect) {
      itemSelect.value = this._item || ITEMS[0].id;
      itemSelect.onchange = () => { this._item = itemSelect.value; };
    }

    this._bindEditor();
    this._draw(canvas);
    this._nav(canvas);
    this._observeCanvasResize(canvas);
    this._updateLabels();
    this._watchActiveGM();
  }

  _bindEditor() {
    const editor = this.element.querySelector("#forge-gm-editor");
    if (!editor || !isCurrentAuthority()) return;

    const seedInput = editor.querySelector("#forge-seed-input");
    const toggle = editor.querySelector("#forge-edit-toggle");
    const generate = editor.querySelector("#forge-generate-btn");
    const save = editor.querySelector("#forge-save-cell-btn");
    const profileInput = editor.querySelector("#forge-pattern-profile");
    const patchScaleInput = editor.querySelector("#forge-patch-scale");
    const roughnessInput = editor.querySelector("#forge-edge-roughness");
    const detailInput = editor.querySelector("#forge-edge-detail");
    const detailScaleInput = editor.querySelector("#forge-detail-scale");
    const stretchInput = editor.querySelector("#forge-stretch");
    const colorCountInput = editor.querySelector("#forge-color-count");
    const previewCanvas = editor.querySelector("#forge-generation-preview-canvas");
    const previewStatus = editor.querySelector("#forge-preview-status");
    const previewButton = editor.querySelector("#forge-preview-refresh");

    seedInput.value = privateGridCache?.seed || game.settings.get(MODULE_ID, SEED_KEY) || "";
    const savedSettings = normalizeGenerationSettings(privateGridCache?.generation);
    profileInput.value = savedSettings.profile;
    patchScaleInput.value = savedSettings.patchScale;
    roughnessInput.value = savedSettings.edgeRoughness;
    detailInput.value = savedSettings.edgeDetail;
    detailScaleInput.value = savedSettings.detailScale;
    stretchInput.value = savedSettings.stretch;
    colorCountInput.value = savedSettings.colorCount;

    const readSettings = () => normalizeGenerationSettings({
      profile: profileInput.value,
      patchScale: patchScaleInput.value,
      edgeRoughness: roughnessInput.value,
      edgeDetail: detailInput.value,
      detailScale: detailScaleInput.value,
      stretch: stretchInput.value,
      colorCount: colorCountInput.value
    });
    const updateValueLabels = settings => {
      editor.querySelector("#forge-patch-scale-value").textContent = settings.patchScale + " клеток";
      editor.querySelector("#forge-edge-roughness-value").textContent = settings.edgeRoughness.toFixed(1);
      editor.querySelector("#forge-edge-detail-value").textContent = settings.edgeDetail.toFixed(1);
      editor.querySelector("#forge-detail-scale-value").textContent = settings.detailScale + " клеток";
      editor.querySelector("#forge-stretch-value").textContent = settings.stretch.toFixed(1) + "×";
    };

    const renderPreview = () => {
      if (this._previewTimer) window.clearTimeout(this._previewTimer);
      this._previewTimer = null;

      let seed = normalizeSeed(seedInput.value);
      if (!seed) {
        seed = makeSeed();
        seedInput.value = seed;
      }
      const materialId = this._material || MATERIALS[0].id;
      const settings = readSettings();
      try {
        renderPatternPreview(previewCanvas, seed, materialId, settings);
        this._generationPreviewSignature = JSON.stringify({ seed, materialId, settings });
        this._generationPreviewSnapshot = { seed, materialId, settings };
        updateValueLabels(settings);
        if (previewStatus) {
          const material = getMaterial(materialId);
          previewStatus.textContent = "Предпросмотр готов · " + material.label +
            " · " + seed.slice(0, 12) + (seed.length > 12 ? "…" : "");
        }
        generate.disabled = false;
      } catch (error) {
        console.error("[Fantasy Forge] Generation preview failed.", error);
        if (previewStatus) previewStatus.textContent = "Не удалось построить предпросмотр.";
        generate.disabled = true;
      }
    };

    const schedulePreview = () => {
      if (this._previewTimer) window.clearTimeout(this._previewTimer);
      if (previewStatus) previewStatus.textContent = "Обновляю предпросмотр…";
      this._previewTimer = window.setTimeout(renderPreview, 140);
    };
    this._scheduleGenerationPreview = schedulePreview;

    const generationInputs = [
      seedInput, profileInput, patchScaleInput, roughnessInput,
      detailInput, detailScaleInput, stretchInput, colorCountInput
    ];
    for (const input of generationInputs) {
      input.addEventListener("input", schedulePreview);
      input.addEventListener("change", schedulePreview);
    }
    previewButton.onclick = renderPreview;

    toggle.textContent = this._edit ? "Правка ВКЛ" : "Правка ВЫКЛ";
    toggle.onclick = () => {
      this._edit = !this._edit;
      toggle.textContent = this._edit ? "Правка ВКЛ" : "Правка ВЫКЛ";
    };

    generate.onclick = async () => {
      const seed = normalizeSeed(seedInput.value);
      if (!seed) return ui.notifications.warn("Укажи seed (не более 128 символов).");
      const settings = readSettings();
      const materialId = this._material || MATERIALS[0].id;
      const signature = JSON.stringify({ seed, materialId, settings });
      if (signature !== this._generationPreviewSignature) {
        renderPreview();
        return ui.notifications.info("Предпросмотр обновлён. Проверь рисунок и нажми генерацию ещё раз.");
      }

      const resetOpened = Boolean(editor.querySelector("#forge-reset-opened")?.checked);
      const currentState = getStoredPublicState();
      const openedCount = countOpenedCells(currentState);
      if (resetOpened && openedCount > 0) {
        const confirmed = window.confirm(
          "Закрыть все " + openedCount + " уже открытых клеток во всех материалах? Это действие нельзя отменить."
        );
        if (!confirmed) return;
      }

      try {
        const nextMap = {
          schemaVersion: PRIVATE_SCHEMA_VERSION,
          seed,
          generation: settings,
          overridesByMaterial: Object.fromEntries(MATERIALS.map(material => [material.id, {}]))
        };
        await game.settings.set(MODULE_ID, MAP_KEY, nextMap);
        await game.settings.set(MODULE_ID, SEED_KEY, seed);
        privateGridCache = nextMap;
        privateGridErrorNotified = false;

        if (resetOpened) {
          const nextState = buildPublicStateAfterSeedChange(currentState, true);
          await game.settings.set(MODULE_ID, STATE_KEY, nextState);
          this.constructor.updateSharedState(nextState);
          broadcastGridChanged();
        }

        this._edit = false;
        toggle.textContent = "Правка ВЫКЛ";
        this._draw(this.element.querySelector("#forge-grid-canvas"));
        ui.notifications.info(resetOpened
          ? "Новая сетка создана. Все ранее открытые клетки закрыты."
          : "Новая сетка создана. Ранее открытые клетки сохранены.");
      } catch (error) {
        console.error("[Fantasy Forge] Private grid regeneration failed.", error);
        ui.notifications.error("Не удалось пересоздать скрытую сетку.");
      }
    };

    save.onclick = async () => {
      const x = Number(editor.querySelector("#forge-cell-x").value);
      const y = Number(editor.querySelector("#forge-cell-y").value);
      if (!Number.isInteger(x) || !Number.isInteger(y) ||
          x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) {
        return ui.notifications.warn("Координаты должны быть целыми числами от 0 до 99.");
      }

      try {
        const materialId = this._material || MATERIALS[0].id;
        const color = safeColor(editor.querySelector("#forge-cell-color").value);
        const result = String(editor.querySelector("#forge-cell-result").value ?? "").slice(0, 160);
        const itemType = this._item || ITEMS[0].id;
        const map = await ensurePrivateGrid();
        const nextMap = foundry.utils.deepClone(map);
        nextMap.overridesByMaterial[materialId][x + "," + y] = {
          x, y, color, result, itemType, manual: true
        };

        const nextState = getStoredPublicState();
        const key = x + "," + y;
        if (nextState.openedByMaterial[materialId][key]) {
          nextState.openedByMaterial[materialId][key] = { x, y, color, result, itemType };
          nextState.revision += 1;
          await game.settings.set(MODULE_ID, STATE_KEY, nextState);
          this.constructor.updateSharedState(nextState);
          broadcastGridChanged();
        }

        await game.settings.set(MODULE_ID, MAP_KEY, nextMap);
        privateGridCache = nextMap;
        ui.notifications.info("Правка клетки сохранена в приватной карте GM.");
      } catch (error) {
        console.error("[Fantasy Forge] Cell edit save failed.", error);
        ui.notifications.error("Не удалось сохранить правку клетки.");
      }
    };

    renderPreview();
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
    this._lastActiveGM = game.users?.activeGM?.id ?? null;
    // Local-only check: no repeated network request unless the active GM changes.
    this._gmWatchTimer = window.setInterval(() => {
      const nextId = game.users?.activeGM?.id ?? null;
      if (nextId === this._lastActiveGM) return;
      this._lastActiveGM = nextId;
      if (isCurrentAuthority()) {
        ensurePrivateGrid()
          .then(() => this.constructor.updateSharedState(getStoredPublicState()))
          .catch(notifyPrivateGridError);
      } else {
        schedulePublicStateRefresh();
      }
    }, 4000);
  }

  async _onClose(options) {
    if (this._gmWatchTimer) window.clearInterval(this._gmWatchTimer);
    this._gmWatchTimer = null;
    this._canvasResizeObserver?.disconnect();
    this._canvasResizeObserver = null;
    if (this._previewTimer) window.clearTimeout(this._previewTimer);
    this._previewTimer = null;
    this._scheduleGenerationPreview = null;
    return super._onClose(options);
  }
  _opened() {
    return this.constructor.sharedState?.openedByMaterial?.[this._material || MATERIALS[0].id] ?? {};
  }
  _updateLabels() {
    const material = getMaterial(this._material || MATERIALS[0].id);
    const item = ITEMS.find(entry => entry.id === (this._item || ITEMS[0].id));
    const summary = this.element.querySelector("#forge-selection-summary");
    const count = this.element.querySelector("#forge-opened-count");
    if (summary && material && item) summary.textContent = `Материал: ${material.label} · Предмет: ${item.label}`;
    if (count) count.textContent = `Раскрыто клеток: ${Object.keys(this._opened()).length}`;
  }
  _updateZoomLabel() {
    const label = this.element.querySelector("#forge-zoom-value");
    const view = this.constructor.viewState.get(this);
    if (label && view) label.textContent = `${Math.round(view.zoom * 100)}%`;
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

  _draw(canvas) {
    if (!canvas?.isConnected) return;
    const context = canvas.getContext("2d");
    const opened = this._opened();
    const width = canvas.clientWidth || 700;
    const height = canvas.clientHeight || 650;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));

    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, pixelWidth, pixelHeight);
    context.fillStyle = "#20232a";
    context.fillRect(0, 0, pixelWidth, pixelHeight);
    context.imageSmoothingEnabled = false;

    const view = this.constructor.viewState.get(this) ?? { zoom: 1, ox: 0, oy: 0 };
    const geometry = this._getGridGeometry(width, height);

    // Every shared cell edge is rounded once in physical pixels. Neighbouring
    // cells therefore meet exactly: no accumulated fractional-coordinate drift.
    for (const cell of Object.values(opened)) {
      const left = this._gridScreenX(cell.x, geometry, view, dpr);
      const right = this._gridScreenX(cell.x + 1, geometry, view, dpr);
      const top = this._gridScreenY(cell.y, geometry, view, dpr);
      const bottom = this._gridScreenY(cell.y + 1, geometry, view, dpr);
      context.fillStyle = safeColor(cell.color);
      context.fillRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
    }

    // Crisp grid lines: one physical pixel, drawn after the cell fills.
    context.fillStyle = "rgba(255,255,255,.24)";
    const boardLeft = this._gridScreenX(0, geometry, view, dpr);
    const boardRight = this._gridScreenX(GRID_SIZE, geometry, view, dpr);
    const boardTop = this._gridScreenY(0, geometry, view, dpr);
    const boardBottom = this._gridScreenY(GRID_SIZE, geometry, view, dpr);
    for (let index = 0; index <= GRID_SIZE; index++) {
      const x = this._gridScreenX(index, geometry, view, dpr);
      const y = this._gridScreenY(index, geometry, view, dpr);
      context.fillRect(x, boardTop, 1, Math.max(0, boardBottom - boardTop));
      context.fillRect(boardLeft, y, Math.max(0, boardRight - boardLeft), 1);
    }

    this._bindCanvasPointer(canvas, width, height);
    this._updateZoomLabel();
  }

  _bindCanvasPointer(canvas, width, height) {
    canvas.onpointerdown = event => {
      if (event.button !== 0) return;
      const rect = canvas.getBoundingClientRect();
      const view = this.constructor.viewState.get(this);
      view.dragging = true;
      view.startX = event.clientX - rect.left;
      view.startY = event.clientY - rect.top;
      view.originX = view.ox; view.originY = view.oy; view.pan = false;
      canvas.setPointerCapture?.(event.pointerId);
    };
    canvas.onpointermove = event => {
      const view = this.constructor.viewState.get(this);
      if (!view?.dragging) return;
      const rect = canvas.getBoundingClientRect();
      const dx = event.clientX - rect.left - view.startX;
      const dy = event.clientY - rect.top - view.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) view.pan = true;
      if (view.pan) {
        view.ox = view.originX + dx; view.oy = view.originY + dy;
        this._draw(canvas);
      }
    };
    const stopDragging = () => {
      const view = this.constructor.viewState.get(this);
      if (view) view.dragging = false;
    };
    canvas.onpointerup = stopDragging;
    canvas.onpointercancel = stopDragging;

    canvas.onclick = async event => {
      const view = this.constructor.viewState.get(this);
      if (view?.pan) { view.pan = false; return; }
      const rect = canvas.getBoundingClientRect();
      const localX = event.clientX - rect.left;
      const localY = event.clientY - rect.top;
      const geometry = this._getGridGeometry(width, height);
      const gridX = (localX - view.ox - geometry.originX * view.zoom) / (view.zoom * geometry.cellSize);
      const gridY = (localY - view.oy - geometry.originY * view.zoom) / (view.zoom * geometry.cellSize);
      const x = Math.floor(gridX);
      const y = Math.floor(gridY);
      if (gridX < 0 || gridY < 0 || gridX >= GRID_SIZE || gridY >= GRID_SIZE ||
          x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) return;

      if (isCurrentAuthority() && this._edit) {
        await this._loadCellIntoEditor(x, y);
        return;
      }

      const payload = { x, y, material: this._material || MATERIALS[0].id };
      try {
        if (isCurrentAuthority()) {
          await ensurePrivateGrid();
          const state = await enqueueReveal(payload, game.user);
          this.constructor.updateSharedState(state);
        } else {
          const gm = game.users?.activeGM;
          if (!gm?.active) throw new Error("Нет активного GM.");
          const state = await gm.query(QUERY_REVEAL, payload, { timeout: 15000 });
          this.constructor.updateSharedState(state);
        }
      } catch (error) {
        console.error("[Fantasy Forge] Cell reveal failed.", error);
        ui.notifications.warn(error?.message || "GM не подтвердил раскрытие клетки.");
      }
    };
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
      view.zoom = 1; view.ox = 0; view.oy = 0; this._draw(canvas);
    };
    canvas.onwheel = event => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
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
    this._draw(canvas);
  }
}

window.FantasyForge = {
  MODULE_ID,
  ForgeGridApp,
  grid: {
    size: GRID_SIZE, hashIndex, getPatchColorIndex, createPatchColorResolver, normalizeGenerationSettings,
    GENERATION_DEFAULTS, GENERATION_PROFILES, renderPatternPreview, getSquareGridGeometry,
    generateCell, normalizePrivateMap, sanitizePublicState, getCellFromPrivateMap,
    countOpenedCells, buildPublicStateAfterSeedChange
  }
};
