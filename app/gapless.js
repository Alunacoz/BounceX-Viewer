/**
 * BounceX Viewer — gapless playback
 *
 * gaplessVideo(el) returns a stand-in for a <video> backed by two elements:
 * the visible one plays while a hidden one buffers whatever comes next.
 * The player code uses it like a normal video. Events and properties always
 * belong to the visible element.
 *
 *   prepare(url)  buffer url in the hidden element (false if already there)
 *   has(url)      is url ready to swap in?
 *   swap()        show the buffered element (then call play())
 *   drop()        forget the buffered video
 *   nearEnd()     time to start buffering the next one?
 */
const PRELOAD_LEAD_SECS = 60

function gaplessVideo(first) {
  let active = first
  let standby = first.cloneNode(false)
  let standbyUrl = null
  standby.removeAttribute('id')
  standby.preload = 'auto'
  standby.dataset.standby = ''
  first.after(standby)

  const api = new EventTarget()
  const listen = api.addEventListener.bind(api)
  const emit = (type) => api.dispatchEvent(new Event(type))

  const EVENTS = [
    'play', 'pause', 'ended', 'seeking', 'seeked', 'emptied', 'canplay',
    'waiting', 'playing', 'progress', 'loadedmetadata', 'durationchange',
    'timeupdate', 'error',
  ]
  for (const el of [active, standby])
    for (const type of EVENTS)
      el.addEventListener(type, () => el === active && emit(type))

  // Touch handlers need the real event, and only the visible video gets touched
  api.addEventListener = (type, fn, options) => {
    if (type.startsWith('touch'))
      for (const el of [active, standby]) el.addEventListener(type, fn, options)
    else listen(type, fn, options)
  }

  for (const key of ['currentTime', 'volume', 'muted', 'src', 'preload'])
    Object.defineProperty(api, key, {
      get: () => active[key],
      set: (v) => (active[key] = v),
    })
  for (const key of [
    'duration', 'paused', 'ended', 'seeking', 'buffered', 'readyState',
    'videoWidth', 'videoHeight', 'playbackRate', 'error',
  ])
    Object.defineProperty(api, key, { get: () => active[key] })
  for (const name of [
    'pause', 'load', 'getAttribute', 'removeAttribute', 'querySelectorAll',
    'getBoundingClientRect',
  ])
    api[name] = (...args) => active[name](...args)

  api.play = () => {
    const el = active
    return el.play().catch((e) => {
      if (el === active && el.paused) emit('pause') // keep the play button honest
      throw e
    })
  }

  function release(el) {
    el.pause()
    el.querySelectorAll('source').forEach((s) => s.remove())
    el.removeAttribute('src')
    el.load()
  }

  api.prepare = (url) => {
    if (url === standbyUrl) return false
    standbyUrl = url
    standby.src = url
    standby.load()
    return true
  }
  api.has = (url) => url === standbyUrl && !standby.error
  api.drop = () => {
    if (standbyUrl === null) return
    standbyUrl = null
    release(standby)
  }
  api.swap = () => {
    const old = active
    active = standby
    standby = old
    standbyUrl = null
    active.volume = old.volume
    active.muted = old.muted
    active.playbackRate = old.playbackRate
    active.id = old.id
    old.removeAttribute('id')
    delete active.dataset.standby
    old.dataset.standby = ''
    release(old)
    // The new element may have loaded long ago: replay what the player waits for
    emit('emptied')
    if (active.readyState >= 1) emit('loadedmetadata')
    if (active.readyState >= 3) emit('canplay')
  }
  api.nearEnd = () => {
    const d = active.duration
    if (!Number.isFinite(d) || d <= 0) return false
    const b = active.buffered
    return (
      d - active.currentTime < PRELOAD_LEAD_SECS ||
      (b.length > 0 && b.end(b.length - 1) >= d - 0.5)
    )
  }

  // iOS only lets an element play later if a user gesture has touched it
  document.addEventListener(
    'pointerdown',
    () => standbyUrl === null && standby.load(),
    { once: true },
  )

  return api
}
