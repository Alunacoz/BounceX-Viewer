/**
 * BounceX Viewer – User Settings
 * Persisted in localStorage; used by player, playlist, and (future) Service Worker cache.
 */

const BX_SETTINGS_KEY = 'bx_viewer_settings'

const DEFAULTS = {
  pathColor: '#f0b429',
  ballColor: '#ffffff',
  bgColor: '#0a0b0f',
  bgTransparent: true,
  topLineInactive: '#ffffff',
  topLineActive: '#3dd6c8',
  bottomLineInactive: '#ffffff',
  bottomLineActive: '#f07849',
  defaultOverlay: false,
  defaultOverlayBg: false,
  defaultFlipY: false,
  defaultZoom: 0.25,
  defaultPathSpeed: 1.0,
  effectsColorEnabled: true,
  effectsTextEnabled: true,
  effectsSpeedEnabled: true,
  dhMode: false,
  keepAwake: true, // mobile: keep the screen on while a video plays (player menu)
  autoplay: false, // single-video player: play the next suggested video when one ends
  autoplayDelaySecs: 5, // wait before autoplaying the next video (0 = instantly)
}

function getSettings() {
  try {
    const raw = localStorage.getItem(BX_SETTINGS_KEY)
    if (!raw) return { ...DEFAULTS }
    const parsed = JSON.parse(raw)
    return { ...DEFAULTS, ...parsed }
  } catch {
    return { ...DEFAULTS }
  }
}

function setSettings(partial) {
  const current = getSettings()
  const next = { ...current, ...partial }
  localStorage.setItem(BX_SETTINGS_KEY, JSON.stringify(next))
  return next
}

function resetSettings() {
  localStorage.removeItem(BX_SETTINGS_KEY)
  return { ...DEFAULTS }
}
