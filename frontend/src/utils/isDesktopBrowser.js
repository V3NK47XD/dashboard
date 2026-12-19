/**
 * Strictly detects whether the current browser is a desktop (PC) browser
 * capable of screen capture via `navigator.mediaDevices.getDisplayMedia`.
 *
 * Returns `false` on mobile phones, tablets (including iPadOS requesting
 * desktop sites), and browsers without screen capture support.
 */
export function isDesktopBrowser() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }

  // Must support the Screen Capture API
  if (
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getDisplayMedia !== 'function'
  ) {
    return false;
  }

  // Reject Chromium User-Agent Client Hints mobile flag when available
  if (navigator.userAgentData && navigator.userAgentData.mobile === true) {
    return false;
  }

  const ua = navigator.userAgent || '';

  // Reject known mobile & tablet User-Agent tokens
  const mobileRegex =
    /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet|Silk|Kindle|PlayBook|BB10|Mobi/i;
  if (mobileRegex.test(ua)) {
    return false;
  }

  // Reject iPadOS 13+ spoofing a macOS Safari User-Agent
  const isIpadDesktopSpoof =
    navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  if (isIpadDesktopSpoof) {
    return false;
  }

  // Reject touch-only devices that have no fine pointer (mouse/trackpad).
  // Note: Touchscreen laptops still report `any-pointer: fine`, so they pass.
  if (typeof window.matchMedia === 'function') {
    const isCoarseOnly =
      window.matchMedia('(pointer: coarse)').matches &&
      !window.matchMedia('(any-pointer: fine)').matches;
    if (isCoarseOnly) {
      return false;
    }
  }

  return true;
}
