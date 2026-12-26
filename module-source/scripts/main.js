const MODULE_ID = "fantasy-forge";
const SOCKET = `module.${MODULE_ID}`;
const STATE_KEY = "sharedGridState";
const PRIVATE_SEED_KEY = "gmPrivateGridSeed";
const GRID_SIZE = 100;
const MATERIALS = [
  { id: "iron", label: "Железо", palette: ["#7f858c","#a7b0b8","#5f6670","#c1c6cb"] },
  { id: "steel", label: "Сталь", palette: ["#5bc0de","#8da8b8","#d2e0e8","#4d7186"] },
  { id: "silver", label: "Серебро", palette: ["#d9dce2","#aeb8c6","#f0f3f8","#8795a8"] },
  { id: "mithril", label: "Мифрил", palette: ["#9370db","#b49ae8","#5bc0de","#d6c8fa"] }
];
const ITEM_TYPES = [
  { id: "sword", label: "Меч" }, { id: "axe", label: "Топор" },
  { id: "dagger", label: "Кинжал" }, { id: "mace", label: "Булава" },
  { id: "bow", label: "Лук" }, { id: "armor", label: "Броня" },
  { id: "shield", label: "Щит" }, { id: "helmet", label: "Шлем" }
];

Hooks.once("init", () => {
  console.info("[Fantasy Forge] init");
  game.settings.register(MODULE_ID, STATE_KEY, {
    name: "Состояние общей сетки кузницы",
    scope: "world",
    config: false,
    type: Object,
    default: { opened: {}, openedByMaterial: {} }
  });

  // Client-scoped setting is stored locally for the GM and is not synchronized to players.
  game.settings.register(MODULE_ID, PRIVATE_SEED_KEY, {
    name: "Секретный seed сетки (GM)",
    scope: "client",
    config: false,
    type: String,
    default: ""
  });

  game.settings.registerMenu(MODULE_ID, "openForge", {
    name: "Кузница",
    label: "Открыть кузницу",
    hint: "Открывает общую исследуемую сетку кузницы.",
    icon: "fas fa-hammer",
    type: ForgeGridApp,
    restricted: false
  });
});

Hooks.once("init", () => {
  // Foundry v13+ targeted queries: players request authoritative state/actions from active GM.
  CONFIG.queries[`${MODULE_ID}.getGridState`] = async () => {
    if (!game.user.isGM) throw new Error("Запрос состояния должен обрабатываться GM.");
    return publicGridState(game.settings.get(MODULE_ID, STATE_KEY));
  };
  CONFIG.queries[`${MODULE_ID}.revealCell`] = async (payload) => {
    if (!game.user.isGM) throw new Error("Раскрытие клетки должно обрабатываться GM.");
    const state = await handleRevealRequest({
      x: payload?.x, y: payload?.y, material: payload?.material, requester: payload?.requester
    });
    return foundry.utils.deepClone(state);
  };
});

Hooks.once("ready", async () => {
  console.info("[Fantasy Forge] ready", {version: game.version, user: game.user?.id, isGM: game.user?.isGM});
  if (game.user.isGM) {
    const current = foundry.utils.deepClone(game.settings.get(MODULE_ID, STATE_KEY));
    // Migrate the formerly world-synchronized seed into GM-local storage.
    let secretSeed = game.settings.get(MODULE_ID, PRIVATE_SEED_KEY) || current.seed;
    if (!secretSeed) secretSeed = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await game.settings.set(MODULE_ID, PRIVATE_SEED_KEY, secretSeed);
    if (Object.prototype.hasOwnProperty.call(current, "seed")) {
      delete current.seed;
      await game.settings.set(MODULE_ID, STATE_KEY, current);
      console.info("[Fantasy Forge] migrated seed to GM-local setting");
    }
    ForgeGridApp.updateSharedState(publicGridState(current));
  }

  game.socket.on(SOCKET, (message) => {
    console.debug("[Fantasy Forge] socket received", message?.type);
    if (!message || typeof message !== "object") return;
    // Never trust a broadcast to contain anything except already-revealed cells.
    if (message.type === "grid-state") ForgeGridApp.updateSharedState(publicGridState(message.state));
  });
});

async function handleRevealRequest(message) {
  const x = Number(message.x), y = Number(message.y);
  const materialId = MATERIALS.some(m => m.id === message.material) ? message.material : MATERIALS[0].id;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) {
    console.warn("[Fantasy Forge] invalid cell coordinates", {x,y});
    return publicGridState(game.settings.get(MODULE_ID, STATE_KEY));
  }
  const state = foundry.utils.deepClone(game.settings.get(MODULE_ID, STATE_KEY));
  const secretSeed = game.settings.get(MODULE_ID, PRIVATE_SEED_KEY);
  if (!secretSeed) {
    console.error("[Fantasy Forge] GM private seed missing; cannot reveal");
    return publicGridState(state);
  }
  const requester = game.users.get(message.requester);
  if (!requester || (!requester.isGM && !requester.active)) {
    console.warn("[Fantasy Forge] rejected reveal request from unknown/inactive user", message.requester);
    return publicGridState(state);
  }
  state.openedByMaterial ??= {};
  state.openedByMaterial[materialId] ??= {};
  const opened = state.openedByMaterial[materialId];
  const key = `${x},${y}`;
  const palette = MATERIALS.find(m => m.id === materialId).palette;
  if (!opened[key]) {
    const colorIndex = deterministicIndex(`${secretSeed}:${materialId}`, x, y, palette.length);
    opened[key] = { x, y, color: palette[colorIndex], result: `Результат ${colorIndex + 1}` };
    await game.settings.set(MODULE_ID, STATE_KEY, state);
    console.info("[Fantasy Forge] revealed and saved", {x,y,material:materialId,count:Object.keys(opened).length});
  } else {
    console.info("[Fantasy Forge] clicked revealed cell", {x,y,material:materialId});
  }
  const publicState = publicGridState(state);
  ForgeGridApp.updateSharedState(publicState);
  game.socket.emit(SOCKET, { type: "grid-state", state: publicState });
  return publicState;
}

function publicGridState(state) {
  const safe = foundry.utils.deepClone(state ?? { opened: {}, openedByMaterial: {} });
  delete safe.seed;
  return safe;
}

function deterministicIndex(seed, x, y, count) {
  let hash = 2166136261;
  const text = `${seed}:${x}:${y}`;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % count;
}

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

class ForgeGridApp extends HandlebarsApplicationMixin(ApplicationV2) {
  static sharedState = { seed: null, opened: {}, openedByMaterial: {} };
  static viewState = new WeakMap();

  static DEFAULT_OPTIONS = {
    id: "fantasy-forge-grid",
    window: { title: "Кузница — исследование сетки", resizable: true },
    position: { width: 900, height: 800 },
    classes: ["fantasy-forge"]
  };

  static PARTS = {
    main: { template: "modules/fantasy-forge/templates/grid.hbs" }
  };

  static updateSharedState(state) {
    this.sharedState = state ?? { seed: null, opened: {}, openedByMaterial: {} };
    // ApplicationV2 render() can retain the existing canvas bitmap. Redraw it
    // directly so newly revealed cells appear immediately, without user panning.
    for (const app of Object.values(ui.windows)) {
      if (!(app instanceof ForgeGridApp)) continue;
      const canvas = app.element?.querySelector("#forge-grid-canvas");
      if (canvas) {
        app._setupCanvas(canvas);
        app._updateZoomLabel();
        app._updateForgeSelectionLabel();
      } else {
        app.render();
      }
    }
  }

  async _prepareContext(_options) {
    if (game.user.isGM) {
      this.constructor.sharedState = publicGridState(game.settings.get(MODULE_ID, STATE_KEY));
    } else {
      const gm = game.users.activeGM;
      if (gm) {
        try {
          const fresh = await gm.query(`${MODULE_ID}.getGridState`, {}, { timeout: 10000 });
          if (fresh && (fresh.openedByMaterial || fresh.opened)) this.constructor.sharedState = publicGridState(fresh);
          console.info("[Fantasy Forge] initial state fetched from GM", {
            openedCount: Object.keys(fresh?.opened ?? {}).length
          });
        } catch (error) {
          console.error("[Fantasy Forge] initial state query failed", error);
        }
      } else {
        console.warn("[Fantasy Forge] no active GM available for state query");
      }
    }
    return {
      gridSize: GRID_SIZE,
      materials: MATERIALS,
      itemTypes: ITEM_TYPES,
      openedCount: Object.keys(this._getOpened()).length
    };
  }

  _onRender(context, options) {
    super._onRender(context, options);
    const canvas = this.element.querySelector("#forge-grid-canvas");
    if (!canvas) {
      console.error("[Fantasy Forge] canvas missing from rendered template");
      return;
    }
    if (!this.constructor.viewState.has(this)) {
      this.constructor.viewState.set(this, { zoom: 1, offsetX: 0, offsetY: 0 });
    }
    const materialSelect = this.element.querySelector("#forge-material-select");
    const itemSelect = this.element.querySelector("#forge-item-select");
    if (materialSelect) {
      materialSelect.value = this._selectedMaterial ?? MATERIALS[0].id;
      materialSelect.onchange = () => {
        this._selectedMaterial = materialSelect.value;
        this._setupCanvas(canvas);
        this._updateForgeSelectionLabel();
      };
    }
    if (itemSelect) {
      itemSelect.value = this._selectedItem ?? ITEM_TYPES[0].id;
      itemSelect.onchange = () => {
        this._selectedItem = itemSelect.value;
        this._updateForgeSelectionLabel();
      };
    }
    this._updateForgeSelectionLabel();
    this._setupCanvas(canvas);
    this._setupNavigation(canvas);
    this._updateZoomLabel();
    console.info("[Fantasy Forge] canvas ready", {openedCount: Object.keys(this.constructor.sharedState.opened ?? {}).length});
    this._startStatePolling();
  }

  _startStatePolling() {
    if (game.user.isGM || this._statePollTimer) return;
    this._statePollTimer = window.setInterval(async () => {
      const gm = game.users.activeGM;
      if (!gm || this._statePollBusy) return;
      this._statePollBusy = true;
      try {
        const fresh = await gm.query(`${MODULE_ID}.getGridState`, {}, { timeout: 8000 });
        const currentCount = Object.keys(this.constructor.sharedState?.opened ?? {}).length;
        const freshCount = Object.keys(fresh?.opened ?? {}).length;
        // Apply only if server-side state differs, avoiding unnecessary canvas redraws.
        if (fresh && (freshCount !== currentCount ||
            JSON.stringify(fresh.openedByMaterial ?? fresh.opened) !== JSON.stringify(this.constructor.sharedState?.openedByMaterial ?? this.constructor.sharedState?.opened ?? {}))) {
          console.info("[Fantasy Forge] polled updated state from GM", {currentCount, freshCount});
          this.constructor.updateSharedState(fresh);
        }
      } catch (error) {
        console.warn("[Fantasy Forge] state polling failed", error);
      } finally {
        this._statePollBusy = false;
      }
    }, 2000);
  }

  async _onClose(options) {
    if (this._statePollTimer) window.clearInterval(this._statePollTimer);
    this._statePollTimer = null;
    this._statePollBusy = false;
    return super._onClose(options);
  }

  _getOpened() {
    const state = this.constructor.sharedState ?? {};
    const materialId = this._selectedMaterial ?? MATERIALS[0].id;
    // New material-aware state is preferred; legacy opened cells remain a safe fallback.
    return state.openedByMaterial?.[materialId] ?? state.opened ?? {};
  }

  _updateForgeSelectionLabel() {
    const material = MATERIALS.find(m => m.id === (this._selectedMaterial ?? MATERIALS[0].id));
    const item = ITEM_TYPES.find(t => t.id === (this._selectedItem ?? ITEM_TYPES[0].id));
    const label = this.element.querySelector("#forge-selection-summary");
    if (label && material && item) label.textContent = `Материал: ${material.label} · Предмет: ${item.label}`;
    const count = this.element.querySelector("#forge-opened-count");
    if (count) count.textContent = `Раскрыто клеток: ${Object.keys(this._getOpened()).length}`;
  }

  _updateZoomLabel() {
    const label = this.element.querySelector("#forge-zoom-value");
    const view = this.constructor.viewState.get(this);
    if (label && view) label.textContent = `${Math.round(view.zoom * 100)}%`;
  }

  _setupCanvas(canvas) {
    const ctx = canvas.getContext("2d");
    const state = this.constructor.sharedState ?? { opened: {} };
    const opened = this._getOpened();
    const cssWidth = canvas.clientWidth || 700;
    const cssHeight = canvas.clientHeight || 650;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(cssWidth * dpr);
    canvas.height = Math.floor(cssHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0,0,cssWidth,cssHeight);
    ctx.fillStyle = "#20232a";
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    const view = this.constructor.viewState.get(this) ?? {zoom:1,offsetX:0,offsetY:0};
    ctx.save();
    ctx.translate(view.offsetX, view.offsetY);
    ctx.scale(view.zoom, view.zoom);

    const cellW = cssWidth / GRID_SIZE;
    const cellH = cssHeight / GRID_SIZE;
    for (const entry of Object.values(opened)) {
      ctx.fillStyle = entry.color;
      ctx.fillRect(entry.x * cellW, entry.y * cellH, Math.ceil(cellW), Math.ceil(cellH));
    }

    // Render all 100x100 cell borders.
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = Math.max(0.35, 0.55 / view.zoom);
    ctx.beginPath();
    for (let i = 0; i <= GRID_SIZE; i++) {
      const px = i * cellW, py = i * cellH;
      ctx.moveTo(px, 0); ctx.lineTo(px, cssHeight);
      ctx.moveTo(0, py); ctx.lineTo(cssWidth, py);
    }
    ctx.stroke();
    ctx.restore();

    canvas.onpointerdown = (event) => {
      if (event.button !== 0) return;
      const rect = canvas.getBoundingClientRect();
      const localX = event.clientX - rect.left, localY = event.clientY - rect.top;
      const stateView = this.constructor.viewState.get(this);
      stateView.dragging = true;
      stateView.dragStartX = localX;
      stateView.dragStartY = localY;
      stateView.startOffsetX = stateView.offsetX;
      stateView.startOffsetY = stateView.offsetY;
      stateView.didPan = false;
      stateView.lastPointerId = event.pointerId;
      canvas.setPointerCapture?.(event.pointerId);
    };
    canvas.onpointermove = (event) => {
      const stateView = this.constructor.viewState.get(this);
      if (!stateView?.dragging) return;
      const rect = canvas.getBoundingClientRect();
      const localX = event.clientX - rect.left, localY = event.clientY - rect.top;
      const dx = localX - stateView.dragStartX, dy = localY - stateView.dragStartY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) stateView.didPan = true;
      if (stateView.didPan) {
        stateView.offsetX = stateView.startOffsetX + dx;
        stateView.offsetY = stateView.startOffsetY + dy;
        this._setupCanvas(canvas);
        this._updateZoomLabel();
      }
    };
    const stopDrag = () => {
      const stateView = this.constructor.viewState.get(this);
      if (stateView) stateView.dragging = false;
    };
    canvas.onpointerup = stopDrag;
    canvas.onpointercancel = stopDrag;

    canvas.onclick = (event) => {
      const stateView = this.constructor.viewState.get(this);
      if (stateView?.didPan) {
        stateView.didPan = false;
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const localX = (event.clientX - rect.left - view.offsetX) / view.zoom;
      const localY = (event.clientY - rect.top - view.offsetY) / view.zoom;
      const x = Math.floor(localX / cssWidth * GRID_SIZE);
      const y = Math.floor(localY / cssHeight * GRID_SIZE);
      if (x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) {
        console.debug("[Fantasy Forge] click outside grid viewport", {x,y});
        return;
      }
      console.info("[Fantasy Forge] cell click", {x,y,userId:game.user.id,isGM:game.user.isGM});
      const request = { type: "reveal-request", x, y, material: this._selectedMaterial ?? MATERIALS[0].id, requester: game.user.id };
      if (game.user.isGM) {
        // GM-local click must be processed directly; Socket.IO may not echo to sender.
        handleRevealRequest(request).catch((error) => console.error("[Fantasy Forge] local GM reveal error", error));
      } else {
        const gm = game.users.activeGM;
        if (!gm) {
          ui.notifications?.warn("Fantasy Forge: сейчас нет подключённого GM.");
          console.warn("[Fantasy Forge] player reveal failed: no active GM");
          return;
        }
        gm.query(`${MODULE_ID}.revealCell`, {x, y, material: request.material, requester: game.user.id}, {timeout: 15000})
          .then((fresh) => {
            if (fresh && (fresh.openedByMaterial || fresh.opened)) {
              console.info("[Fantasy Forge] GM query acknowledged reveal", {
                x, y, openedCount: Object.keys(fresh.opened ?? {}).length
              });
              this.constructor.updateSharedState(fresh);
            } else {
              console.warn("[Fantasy Forge] GM query returned no valid grid state", fresh);
            }
          })
          .catch((error) => {
            console.error("[Fantasy Forge] player reveal query failed", error);
            ui.notifications?.error("Fantasy Forge: GM не подтвердил раскрытие клетки. Проверьте подключение GM.");
          });
        console.debug("[Fantasy Forge] player reveal query sent", {x,y,gm:gm.id});
      }
    };
  }

  _setupNavigation(canvas) {
    const view = this.constructor.viewState.get(this);
    const zoomIn = this.element.querySelector("[data-action='zoom-in']");
    const zoomOut = this.element.querySelector("[data-action='zoom-out']");
    const reset = this.element.querySelector("[data-action='zoom-reset']");
    if (zoomIn) zoomIn.onclick = () => this._zoomAt(canvas, 1.25, canvas.clientWidth/2, canvas.clientHeight/2);
    if (zoomOut) zoomOut.onclick = () => this._zoomAt(canvas, 0.8, canvas.clientWidth/2, canvas.clientHeight/2);
    if (reset) reset.onclick = () => {
      view.zoom = 1; view.offsetX = 0; view.offsetY = 0;
      this._setupCanvas(canvas); this._updateZoomLabel();
    };
    canvas.onwheel = (event) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      this._zoomAt(canvas, event.deltaY < 0 ? 1.15 : 0.87, event.clientX-rect.left, event.clientY-rect.top);
    };
  }

  _zoomAt(canvas, factor, cursorX, cursorY) {
    const view = this.constructor.viewState.get(this);
    const oldZoom = view.zoom;
    const nextZoom = Math.min(24, Math.max(1, oldZoom * factor));
    const actualFactor = nextZoom / oldZoom;
    view.offsetX = cursorX - (cursorX - view.offsetX) * actualFactor;
    view.offsetY = cursorY - (cursorY - view.offsetY) * actualFactor;
    view.zoom = nextZoom;
    this._setupCanvas(canvas);
    this._updateZoomLabel();
  }
}

window.FantasyForge = { MODULE_ID, ForgeGridApp };
