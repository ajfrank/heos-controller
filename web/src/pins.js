// Pinned Quick Picks live in localStorage (per-tablet, no sync). Shared by
// QuickPicks (render + edit), SearchResults (long-press to pin) and App (pin
// count decides whether the Quick Picks card shows at all).
export const PINS_KEY = 'heos.quickpicks.pins';
export const PINS_CHANGED_EVENT = 'heos:pins-changed';
const PIN_CAP = 8;

export function loadPins() {
  try {
    const v = JSON.parse(localStorage.getItem(PINS_KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

export function savePins(pins) {
  try { localStorage.setItem(PINS_KEY, JSON.stringify(pins)); } catch {}
}

// Add (or move to front) a pin and notify listeners via a window event, so
// other components can pin without prop-drilling.
export function pinItem(item) {
  if (!item?.uri) return;
  const cur = loadPins().filter((p) => p.uri !== item.uri);
  savePins([item, ...cur].slice(0, PIN_CAP));
  window.dispatchEvent(new CustomEvent(PINS_CHANGED_EVENT));
}
