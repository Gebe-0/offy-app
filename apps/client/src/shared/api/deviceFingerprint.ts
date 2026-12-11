let cachedFingerprint: Promise<string | null> | null = null;

export function getDeviceFingerprint(): Promise<string | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  const bridge = window.offyElectron;
  if (!bridge?.getDeviceFingerprint) {
    return Promise.resolve(null);
  }
  if (!cachedFingerprint) {
    cachedFingerprint = bridge.getDeviceFingerprint().catch(() => null);
  }
  return cachedFingerprint;
}
