/* Fantasy Forge release notifier.
 * GM-side polling only; no server changes or external audio assets required.
 */
const MODULE_ID = "fantasy-forge";
const RELEASE_API = "https://api.github.com/repos/trollcoach/fantasy-forge/releases/latest";
const RELEASES_PAGE = "https://github.com/trollcoach/fantasy-forge/releases";
const CHECK_INTERVAL_MS = 10 * 60 * 1000;

let checkTimer = null;
let audioContext = null;
let audioUnlocked = false;
let lastNotifiedVersion = null;

function parseVersion(value) {
  const match = String(value ?? "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  return match ? match.slice(1, 4).map(Number) : null;
}

function isNewerVersion(candidate, installed) {
  const a = parseVersion(candidate);
  const b = parseVersion(installed);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

async function unlockAudio() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioContext) audioContext = new AudioCtx();
    if (audioContext.state === "suspended") await audioContext.resume();
    audioUnlocked = audioContext.state === "running";
  } catch (error) {
    console.debug("[Fantasy Forge] Audio unlock was blocked by the browser.", error);
  }
}

function playReleaseChime() {
  if (!audioUnlocked || !audioContext || audioContext.state !== "running") return;
  try {
    const now = audioContext.currentTime;
    [880, 1174.66, 1568].forEach((frequency, index) => {
      const start = now + index * 0.18;
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(frequency, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.14, start + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
      oscillator.connect(gain);
      gain.connect(audioContext.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.17);
    });
  } catch (error) {
    console.warn("[Fantasy Forge] Could not play release chime.", error);
  }
}

async function checkLatestRelease({ initial = false } = {}) {
  try {
    const response = await fetch(RELEASE_API, {
      method: "GET",
      cache: "no-store",
      headers: { Accept: "application/vnd.github+json" }
    });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
    const release = await response.json();
    if (release.draft || release.prerelease || !release.tag_name) return;

    const latest = release.tag_name;
    const installed = game.modules.get(MODULE_ID)?.version;
    if (!installed || !isNewerVersion(latest, installed)) return;
    if (lastNotifiedVersion === latest) return;

    lastNotifiedVersion = latest;
    ui.notifications.warn(`Fantasy Forge: доступно обновление ${latest} (установлена ${installed}). Подробности: GitHub Releases.`, { permanent: true });
    if (!initial) playReleaseChime();
    console.info(`[Fantasy Forge] New release detected: ${latest}; installed: ${installed}.`);
  } catch (error) {
    console.debug("[Fantasy Forge] Release check failed; will retry on the next interval.", error);
  }
}

Hooks.once("ready", () => {
  if (!game.user.isGM || checkTimer) return;

  // Audio is unlocked only after a real interaction, respecting browser autoplay policy.
  const unlockOnce = () => {
    unlockAudio();
    window.removeEventListener("pointerdown", unlockOnce, true);
    window.removeEventListener("keydown", unlockOnce, true);
  };
  window.addEventListener("pointerdown", unlockOnce, true);
  window.addEventListener("keydown", unlockOnce, true);

  // The initial check warns if installed version is already behind, but does not sound.
  checkLatestRelease({ initial: true });
  checkTimer = window.setInterval(() => checkLatestRelease(), CHECK_INTERVAL_MS);
});

Hooks.once("shutdown", () => {
  if (checkTimer) window.clearInterval(checkTimer);
  checkTimer = null;
  if (audioContext) audioContext.close().catch(() => {});
  audioContext = null;
  audioUnlocked = false;
});
