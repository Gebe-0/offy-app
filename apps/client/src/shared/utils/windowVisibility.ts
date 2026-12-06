type VisibilityListener = (visible: boolean) => void;

let electronVisible = true;
let visible = true;
let subscribed = false;
const listeners = new Set<VisibilityListener>();

function recomputeVisibility(): void {
  const docVisible = typeof document === "undefined" ? true : !document.hidden;
  const next = electronVisible && docVisible;
  if (next === visible) return;
  visible = next;
  for (const listener of listeners) listener(visible);
}

export function applyWindowVisibility(next: boolean): void {
  electronVisible = next;
  recomputeVisibility();
}

function ensureSubscribed(): void {
  if (subscribed || typeof window === "undefined") return;
  subscribed = true;
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", recomputeVisibility);
    recomputeVisibility();
  }
  window.linerElectron?.onWindowStateChange?.((state) => {
    applyWindowVisibility(state.isVisible !== false);
  });
}

export function isWindowVisible(): boolean {
  ensureSubscribed();
  return visible;
}

export function onWindowVisibilityChange(
  listener: VisibilityListener,
): () => void {
  ensureSubscribed();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
