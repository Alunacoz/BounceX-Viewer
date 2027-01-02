/**
 * BounceX Viewer — OSSM support
 *
 * Streams the active .bx path to an OSSM running OSSM Sauce firmware, in sync
 * with the <video>. Mirrors what the OSSM Sauce Godot app does in path mode:
 *
 *   prepare(t): PAUSE → RESET → HOMING(depth at t) → wait RESPONSE(HOMING)
 *               → send cascade MOVE + next 6 MOVEs   (firmware queue = 10 moves)
 *   play:       SET_GLOBAL_ACCELERATION(ramp) → PLAY(MOVE, t_ms) → keep topping up
 *               the queue as the video plays → restore acceleration after 0.8 s
 *   pause/seek: PAUSE, then prepare() again at the new time.
 *
 * Transport: browser ⇄ relay (scripts/ossm_relay.py) ⇄ OSSM.
 *
 * Extras:
 *   - scrubbing the progress bar halts the OSSM; it only re-syncs on release
 *   - arrow-key seeking halts the OSSM; it re-syncs shortly after the last press
 *   - a "Syncing OSSM…" overlay shows while the rail homes to the ball position
 *   - swapping paths mid-playback (bx dropdown, playlist track) re-syncs + resumes
 *   - DH mode: every peak becomes a full-range stroke (min → max → min)
 *   - non-player pages park the rail at its minimum while OSSM is enabled
 *   - BxOssm.preview('min'|'max') for the settings page
 *
 * Hooks into player-core.js WITHOUT editing it: wraps buildPath() (to learn the
 * raw marker data behind each path) and createPlayerEngine() (to get the video
 * element, offset, and path swaps). Load this file after player-core.js.
 */
;(function () {
  'use strict'

  // ── Config (separate localStorage key; settings.js untouched) ──────────────
  const CFG_KEY = 'bx_ossm_settings'
  const CFG_DEFAULTS = {
    enabled: false, // default state when a video page opens
    maxSpeed: 25000, // steps/s   (Sauce app default)
    maxAccel: 500000, // steps/s²  (Sauce app default)
    rangeMin: 0, // % of rail
    rangeMax: 100, // % of rail
    invert: false, // motor direction (depth 1 = bottom)
    offsetMs: 0, // +ve = OSSM moves earlier than video
    homingSpeed: 1000, // steps/s, "syncing speed"
    dhStrokeMs: 500, // DH mode: time for each half-stroke (lower = faster, capped by max speed)
  }
  const RAMP_ACCEL = 60000 // Sauce app drops accel for 0.8 s after PLAY
  const KEY_SEEK_GRACE_MS = 600 // arrow-key seeks: quiet time before re-syncing

  function getConfig() {
    try {
      return { ...CFG_DEFAULTS, ...JSON.parse(localStorage.getItem(CFG_KEY) || '{}') }
    } catch {
      return { ...CFG_DEFAULTS }
    }
  }
  function setConfig(partial) {
    const next = { ...getConfig(), ...partial }
    try {
      localStorage.setItem(CFG_KEY, JSON.stringify(next))
    } catch {}
    return next
  }

  // ── Protocol ───────────────────────────────────────────────────────────────
  const CMD = {
    RESPONSE: 0x00,
    MOVE: 0x01,
    PLAY: 0x05,
    PAUSE: 0x06,
    RESET: 0x07,
    HOMING: 0x08,
    CONNECTION: 0x09,
    SET_SPEED_LIMIT: 0x0a,
    SET_GLOBAL_ACCELERATION: 0x0b,
    SET_RANGE_LIMIT: 0x0c,
    SET_HOMING_SPEED: 0x0d,
  }
  const MODE_MOVE = 2
  const LOOKAHEAD = 6 // moves kept queued ahead of the playhead (firmware queue = 10)

  // .bx uses Godot Tween.TransitionType; firmware has its own, smaller enum:
  //   firmware: 0 LINEAR 1 SINE 2 CIRC 3 EXPO 4 QUAD 5 CUBIC 6 QUART 7 QUINT
  // Godot types with no firmware equivalent (Elastic 6, Bounce 9, Back 10,
  // Spring 11) are sampled into short linear moves instead.
  const TRANS_MAP = { 0: 0, 1: 1, 2: 7, 3: 6, 4: 4, 5: 3, 7: 5, 8: 2 }
  // Ease: Godot and firmware agree (0 In, 1 Out, 2 InOut, 3 OutIn).
  const SAMPLE_STEP_MS = 40

  function buf(len, fn) {
    const b = new ArrayBuffer(len)
    fn(new DataView(b))
    return b
  }
  const pCmd = (c) => buf(1, (v) => v.setUint8(0, c))
  const pU32 = (c, x) =>
    buf(5, (v) => {
      v.setUint8(0, c)
      v.setUint32(1, x >>> 0, true)
    })
  const pPlay = (ms) =>
    buf(6, (v) => {
      v.setUint8(0, CMD.PLAY)
      v.setUint8(1, MODE_MOVE)
      v.setUint32(2, ms >>> 0, true)
    })
  const pRange = (which, lim) =>
    buf(4, (v) => {
      v.setUint8(0, CMD.SET_RANGE_LIMIT)
      v.setUint8(1, which)
      v.setUint16(2, lim, true)
    })
  const pMove = (ms, pos, trans, ease, aux) =>
    buf(10, (v) => {
      v.setUint8(0, CMD.MOVE)
      v.setUint32(1, ms >>> 0, true)
      v.setUint16(5, pos, true)
      v.setUint8(7, trans)
      v.setUint8(8, ease)
      v.setUint8(9, aux)
    })

  // ── State ──────────────────────────────────────────────────────────────────
  const S = {
    video: null,
    getOffsetSecs: () => 0,
    enabled: false,
    ws: null,
    wsRetry: null,
    deviceUp: false,
    inited: false,
    dataRef: null, // raw markerData of loaded path (identity check)
    mk: [], // original markers  {ms,d,t,e,a}
    mv: [], // moves to send     {ms,d,ot,oe,a}
    next: 0, // next mv index to send
    playing: false, // PLAY issued (or waiting to)
    waitStart: false, // video time before path start
    stalled: false, // video buffering
    selfPause: false, // we paused the video ourselves
    gen: 0, // invalidates in-flight async prepares
    prepared: null, // {ms}
    homingResolve: null,
    tick: null,
    prepTimer: null,
    accelTimer: null,
    graceTimer: null, // set while waiting for arrow-key seeking to settle
    btn: null,
    videoKey: null, // id of the video being played (per-video sync offset)
    videoOffsetMs: 0,
    scrubbing: false, // user is dragging the progress bar
    holding: false, // startPlay is holding the video while syncing
    handoff: null, // {depth}: switching videos, blend from here instead of homing
    endDepth: null, // where the rail stopped when the video ended
    base: null, // the path's own moves while S.mv holds a longer device stream
    shift: 0, // device time minus path time
    upNext: null, // next video's path, already appended to S.mv
    crossing: false, // between two videos, device still running
    adopted: false,
    crossTimer: null,
    inflight: null, // {ms, g, promise} of the prepare() currently running
    overlay: null,
    syncCount: 0,
    idle: false, // non-player page: just park the rail at min
    idleHomed: false,
    peaksMs: [],
    previewTimer: null,
    hasControl: false, // this tab has sent commands and was not preempted
    note: '', // shown on the button when OSSM is off for a special reason
    clock: null, // {ms, wall}: where the device's play clock should be
    lastDriftCheck: 0,
  }
  const DRIFT_MS = 100 // re-PLAY when device and video clocks differ by more

  const clamp = (x, a, b) => Math.min(b, Math.max(a, x))

  // ── Path → moves ───────────────────────────────────────────────────────────
  function buildMoves(markerData) {
    const mk = Object.entries(markerData)
      .map(([k, v]) => ({
        ms: Math.round((parseInt(k) / 60) * 1000),
        d: parseFloat(v[0]) || 0,
        t: v[1] | 0,
        e: v[2] | 0,
        a: v[3] | 0,
      }))
      .sort((a, b) => a.ms - b.ms)
    if (mk.length && mk[0].ms > 0)
      mk.unshift({ ms: 0, d: mk[0].d, t: 0, e: 0, a: 0 })

    const mv = []
    for (let i = 0; i < mk.length; i++) {
      const m = mk[i]
      const prev = mk[i - 1]
      if (i === 0 || m.t in TRANS_MAP || m.ms - prev.ms < 2) {
        mv.push({ ms: m.ms, d: m.d, ot: TRANS_MAP[m.t] ?? 0, oe: m.e, a: m.a })
      } else {
        const span = m.ms - prev.ms
        const n = clamp(Math.round(span / SAMPLE_STEP_MS), 2, 120)
        for (let s = 1; s <= n; s++) {
          const t = s / n
          const d =
            s === n ? m.d : prev.d + (m.d - prev.d) * godotEase(t, m.t, m.e)
          mv.push({
            ms: s === n ? m.ms : prev.ms + Math.round(span * t),
            d,
            ot: 0,
            oe: 0,
            a: s === n ? m.a : 0,
          })
        }
      }
    }
    S.mk = mk
    S.mv = mv
  }

  const useDh = () =>
    typeof getSettings === 'function' && getSettings().dhMode === true

  /** Same rule the viewer's engine uses when no explicit peaks are supplied. */
  function derivePeaks(path) {
    const out = []
    let prevDir = 0
    for (let f = 1; f < path.length - 1; f++) {
      if (path[f] < 0 || path[f - 1] < 0) {
        prevDir = 0
        continue
      }
      const dir = Math.sign(path[f] - path[f - 1])
      if (dir !== 0 && prevDir !== 0 && dir !== prevDir) out.push(f)
      if (dir !== 0) prevDir = dir
    }
    return out
  }

  /**
   * DH mode: ignore the .bx waveform. At each peak (the same hit points the
   * viewer draws as circles) dwell at min, stroke to max, stroke back to min.
   * Stroke time is short so the firmware's speed limit is what actually sets
   * the speed; users tune it with "Max speed" / "DH stroke time".
   */
  function buildDhMoves(peaksMs) {
    const stroke = clamp(getConfig().dhStrokeMs || 500, 20, 2000)
    const T = [...new Set(peaksMs)].sort((a, b) => a - b)
    const mv = [{ ms: 0, d: 0, ot: 0, oe: 0, a: 0 }]
    let last = 0
    for (let i = 0; i < T.length; i++) {
      const t = T[i]
      const gapPrev = i ? t - T[i - 1] : Infinity
      const gapNext = i < T.length - 1 ? T[i + 1] - t : Infinity
      const rise = Math.round(Math.min(stroke, gapPrev / 2))
      const fall = Math.round(Math.min(stroke, gapNext / 2))
      if (t - rise > last) {
        mv.push({ ms: t - rise, d: 0, ot: 0, oe: 0, a: 0 })
        last = t - rise
      }
      const hit = Math.max(t, last + 1)
      mv.push({ ms: hit, d: 1, ot: 0, oe: 0, a: 0 })
      last = hit
      if (fall > 0) {
        mv.push({ ms: hit + fall, d: 0, ot: 0, oe: 0, a: 0 })
        last = hit + fall
      }
    }
    S.mv = mv
    S.mk = mv.map((m) => ({ ms: m.ms, d: m.d, t: 0, e: 0, a: 0 }))
  }

  function setPath(markerData, peaks, path) {
    if (markerData === S.dataRef) return // same path (e.g. rebuilt after metadata load)
    if (S.crossing) {
      if (!markerData) return // blank placeholder while the next path loads
      if (S.upNext && markerData === S.upNext.data) return adoptNext()
    }
    const wasPlaying =
      S.enabled && S.video && !S.video.paused && !S.selfPause && !S.scrubbing
    S.dataRef = markerData || null
    haltDevice()
    S.mk = []
    S.mv = []
    S.peaksMs = []
    if (markerData) {
      try {
        let pk = Array.isArray(peaks) && peaks.length ? peaks : null
        if (!pk && path && path.length) pk = derivePeaks(path)
        S.peaksMs = (pk || []).map((f) => Math.round((f / 60) * 1000))
        if (useDh()) buildDhMoves(S.peaksMs)
        else buildMoves(markerData)
      } catch (e) {
        console.warn('[ossm] could not build moves:', e)
      }
      if (wasPlaying) {
        // Path swapped under a playing video: sync to the ball, then resume.
        setTimeout(() => {
          if (
            S.enabled &&
            S.video &&
            !S.video.paused &&
            !S.playing &&
            !S.holding &&
            !S.scrubbing &&
            S.mv.length
          )
            startPlay()
        }, 0)
      } else {
        schedulePrepare(true)
      }
    }
  }

  function depthAt(ms) {
    const mk = S.mk
    if (!mk.length) return 0
    let lo = 0,
      hi = mk.length - 1
    if (ms <= mk[0].ms) return mk[0].d
    if (ms >= mk[hi].ms) return mk[hi].d
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (mk[mid].ms <= ms) lo = mid
      else hi = mid
    }
    const a = mk[lo],
      b = mk[hi]
    const t = (ms - a.ms) / (b.ms - a.ms)
    return a.d + (b.d - a.d) * godotEase(t, b.t, b.e)
  }

  /** Index of the last move with ms <= t (0 if none). */
  function cascadeIdx(ms) {
    const mv = S.mv
    let lo = 0,
      hi = mv.length - 1,
      ans = 0
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (mv[mid].ms <= ms) {
        ans = mid
        lo = mid + 1
      } else hi = mid - 1
    }
    return ans
  }

  const posOf = (d) => Math.round(clamp(getConfig().invert ? 1 - d : d, 0, 1) * 10000)
  const movePkt = (m) => pMove(m.ms, posOf(m.d), m.ot, m.oe, m.a)
  const pathMs = () =>
    (S.video.currentTime - S.getOffsetSecs()) * 1000 +
    getConfig().offsetMs +
    S.videoOffsetMs

  // ── Socket ─────────────────────────────────────────────────────────────────
  const canSend = () => !!(S.ws && S.ws.readyState === 1 && S.deviceUp)
  function send(b) {
    if (!canSend()) return
    S.hasControl = true
    S.ws.send(b)
  }

  async function getPort() {
    let cfg = null
    try {
      cfg = window._bxConfigP
        ? await window._bxConfigP
        : await (await fetch('/config.json', { cache: 'no-store' })).json()
    } catch {}
    return (cfg && cfg.ossmPort) || 8008
  }

  async function ensureSocket(force) {
    if (S.ws || (!S.enabled && !force)) return
    const port = await getPort()
    if (S.ws || (!S.enabled && !force)) return
    // ?idle=1 tells the relay this is a non-player page: it may park the rail
    // but must never steal the device from a tab that is actually playing.
    const ws = new WebSocket(
      `ws://${location.hostname}:${port}/browser${S.idle ? '?idle=1' : ''}`,
    )
    ws.binaryType = 'arraybuffer'
    S.ws = ws
    ws.onopen = updateBtn
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        let msg
        try {
          msg = JSON.parse(ev.data)
        } catch {
          return
        }
        if (msg.type === 'preempted') {
          releaseControl()
          return
        }
        if (msg.type === 'status') {
          const was = S.deviceUp
          S.deviceUp = !!msg.device
          if (!S.deviceUp) onDeviceLost()
          else if (!was || !S.inited) onDeviceReady()
          updateBtn()
        }
        return
      }
      const b = new Uint8Array(ev.data)
      if (b[0] !== CMD.RESPONSE) return
      if (b[1] === CMD.CONNECTION) {
        S.inited = false // device (re)connected
        onDeviceReady()
      } else if (b[1] === CMD.HOMING && S.homingResolve) {
        const r = S.homingResolve
        S.homingResolve = null
        r(true)
      }
    }
    ws.onclose = () => {
      if (S.ws === ws) S.ws = null
      S.deviceUp = false
      onDeviceLost()
      updateBtn()
      if (S.enabled) S.wsRetry = setTimeout(ensureSocket, 2000)
    }
    ws.onerror = () => {}
    updateBtn()
  }

  function closeSocket() {
    clearTimeout(S.wsRetry)
    const ws = S.ws
    S.ws = null
    S.deviceUp = false
    S.inited = false
    if (ws) {
      ws.onclose = null
      try {
        ws.close()
      } catch {}
    }
    updateBtn()
  }

  function sendInit() {
    const c = getConfig()
    send(pU32(CMD.SET_SPEED_LIMIT, Math.min(c.maxSpeed, 200000)))
    send(pU32(CMD.SET_GLOBAL_ACCELERATION, Math.min(c.maxAccel, 2147483647)))
    send(pRange(0, Math.round(clamp(c.rangeMin, 0, 100) * 100)))
    send(pRange(1, Math.round(clamp(c.rangeMax, 0, 100) * 100)))
    send(pU32(CMD.SET_HOMING_SPEED, c.homingSpeed))
  }

  /** Player-menu edits: re-send the limits to a running device (debounced). */
  let liveTimer = null
  function scheduleLive() {
    clearTimeout(liveTimer)
    liveTimer = setTimeout(() => {
      if (canSend() && S.inited) sendInit()
    }, 150)
  }

  /** DH stroke time changed: rebuild the DH path and re-sync. */
  let dhTimer = null
  function scheduleDhRebuild() {
    clearTimeout(dhTimer)
    dhTimer = setTimeout(() => {
      if (!useDh() || !S.dataRef) return
      const wasPlaying = S.enabled && S.video && !S.video.paused
      buildDhMoves(S.peaksMs)
      haltDevice()
      if (wasPlaying) startPlay()
      else schedulePrepare(false)
    }, 400)
  }

  // ── Per-video sync offset (the nudge buttons) ───────────────────────────────
  const OFFSETS_KEY = 'bx_ossm_video_offsets'
  function readOffsets() {
    try {
      return JSON.parse(localStorage.getItem(OFFSETS_KEY) || '{}')
    } catch {
      return {}
    }
  }
  function loadVideoOffset() {
    S.videoOffsetMs = (S.videoKey && Number(readOffsets()[S.videoKey])) || 0
  }
  function saveVideoOffset() {
    if (!S.videoKey) return
    const m = readOffsets()
    if (S.videoOffsetMs) m[S.videoKey] = S.videoOffsetMs
    else delete m[S.videoKey]
    try {
      localStorage.setItem(OFFSETS_KEY, JSON.stringify(m))
    } catch {}
  }
  function setVideoKey(id) {
    S.videoKey = id || null
    loadVideoOffset()
    updateOffsetUI()
  }
  /** Apply a changed offset right away: re-PLAY while running, re-sync when paused. */
  function resyncAfterOffsetChange() {
    if (!S.enabled || !S.video) return
    if (S.playing && !S.stalled && !S.waitStart && canSend()) {
      const t = Math.max(0, pathMs() + S.shift)
      send(pPlay(Math.round(t)))
      S.clock = { ms: t, wall: performance.now() }
    } else {
      S.prepared = null // next play / prepare re-homes at the shifted position
      if (S.video.paused) schedulePrepare(false)
    }
  }
  function nudgeOffset(delta) {
    if (!S.videoKey) return
    S.videoOffsetMs = clamp(S.videoOffsetMs + delta, -5000, 5000)
    saveVideoOffset()
    updateOffsetUI()
    resyncAfterOffsetChange()
  }
  function resetVideoOffset() {
    S.videoOffsetMs = 0
    saveVideoOffset()
    updateOffsetUI()
    resyncAfterOffsetChange()
  }

  function onDeviceReady() {
    if (!S.enabled || !canSend()) return
    if (!S.inited) {
      sendInit()
      S.inited = true
    }
    if (S.idle) {
      // Not in a video player: park the rail at its minimum.
      if (!S.idleHomed) {
        S.idleHomed = true
        send(pU32(CMD.HOMING, 0))
      }
      return
    }
    if (S.video && !S.video.paused) startPlay()
    else schedulePrepare(true)
  }

  function onDeviceLost() {
    S.inited = false
    S.idleHomed = false
    S.playing = false
    S.prepared = null
    S.gen++
    stopTick()
    if (S.homingResolve) {
      const r = S.homingResolve
      S.homingResolve = null
      r(false)
    }
  }

  // ── Motion control ─────────────────────────────────────────────────────────
  function waitHoming(timeoutMs) {
    if (S.homingResolve) S.homingResolve(false)
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        if (S.homingResolve === wrapped) S.homingResolve = null
        resolve(false)
      }, timeoutMs)
      const wrapped = (ok) => {
        clearTimeout(t)
        resolve(ok)
      }
      S.homingResolve = wrapped
    })
  }

  /** Another tab took over the device: go quiet WITHOUT sending anything. */
  function releaseControl() {
    S.enabled = false
    S.hasControl = false
    S.note = 'in use by another tab'
    try {
      sessionStorage.setItem('bx_ossm_on', '0')
    } catch {}
    S.gen++
    S.playing = false
    S.waitStart = false
    S.stalled = false
    S.prepared = null
    S.clock = null
    clearTimeout(S.accelTimer)
    clearTimeout(S.prepTimer)
    stopTick()
    if (S.homingResolve) {
      const r = S.homingResolve
      S.homingResolve = null
      r(false)
    }
    closeSocket()
    updateBtn()
  }

  function haltDevice() {
    if (S.base) {
      S.mv = S.base
      S.base = null
    }
    S.shift = 0
    S.upNext = null
    S.crossing = false
    clearTimeout(S.crossTimer)
    S.gen++
    S.clock = null
    S.playing = false
    S.waitStart = false
    S.stalled = false
    S.prepared = null
    clearTimeout(S.accelTimer)
    clearTimeout(S.prepTimer)
    stopTick()
    if (S.homingResolve) {
      const r = S.homingResolve
      S.homingResolve = null
      r(false)
    }
    send(pCmd(CMD.PAUSE))
  }

  // ── Sync overlay ───────────────────────────────────────────────────────────
  function ensureOverlay() {
    if (S.overlay) return S.overlay
    const wrap = document.getElementById('videoWrap')
    if (!wrap) return null
    const o = document.createElement('div')
    o.className = 'video-overlay'
    o.id = 'ossmSyncOverlay'
    o.setAttribute('aria-hidden', 'true')
    o.innerHTML =
      '<span class="video-overlay-spinner"></span>' +
      '<span class="video-overlay-text">Syncing OSSM…</span>'
    wrap.appendChild(o)
    S.overlay = o
    return o
  }

  function showSync(delta) {
    S.syncCount = Math.max(0, S.syncCount + delta)
    const o = ensureOverlay()
    if (!o) return
    if (S.syncCount > 0) o.removeAttribute('aria-hidden')
    else o.setAttribute('aria-hidden', 'true')
  }

  /**
   * Home to the path depth at `ms` and pre-load the move queue.
   * `overlay` shows the "Syncing OSSM…" overlay while it runs.
   */
  function prepare(ms, overlay) {
    S.handoff = null // homing: nothing left to blend from
    const target = Math.max(0, ms)
    const g = ++S.gen
    stopTick()
    S.playing = false
    S.prepared = null
    const promise = (async () => {
      await null // let S.inflight be assigned before any early return's finally
      if (overlay) showSync(1)
      try {
        if (g !== S.gen || !canSend() || !S.mv.length) return false
        send(pCmd(CMD.PAUSE))
        send(pCmd(CMD.RESET))
        const homed = waitHoming(20000)
        send(pU32(CMD.HOMING, posOf(depthAt(target))))
        const ok = await homed
        if (g !== S.gen || !ok || !canSend()) return false
        const c = cascadeIdx(target)
        send(movePkt(S.mv[c]))
        let k = c + 1
        for (; k <= c + LOOKAHEAD && k < S.mv.length; k++)
          send(movePkt(S.mv[k]))
        S.next = k
        S.prepared = { ms: target }
        return true
      } finally {
        if (overlay) showSync(-1)
        if (S.inflight && S.inflight.g === g) S.inflight = null
      }
    })()
    S.inflight = { ms: target, g, promise }
    return promise
  }

  function schedulePrepare(overlay) {
    clearTimeout(S.prepTimer)
    if (!S.enabled || !S.video || S.idle || S.graceTimer) return
    S.prepTimer = setTimeout(() => {
      if (
        S.enabled &&
        S.video.paused &&
        !S.playing &&
        !S.scrubbing &&
        !S.holding &&
        canSend()
      )
        prepare(pathMs(), !!overlay)
    }, 200)
  }

  function sendPlay(ms) {
    send(pU32(CMD.SET_GLOBAL_ACCELERATION, RAMP_ACCEL))
    send(pPlay(Math.max(0, ms)))
    S.clock = { ms: Math.max(0, ms), wall: performance.now() }
    clearTimeout(S.accelTimer)
    S.accelTimer = setTimeout(() => {
      if (S.playing) send(pU32(CMD.SET_GLOBAL_ACCELERATION, Math.min(getConfig().maxAccel, 2147483647)))
    }, 800)
  }

  async function startPlay() {
    if (
      !S.enabled ||
      !S.video ||
      !canSend() ||
      !S.mv.length ||
      S.scrubbing ||
      S.playing ||
      S.holding ||
      S.graceTimer
    )
      return
    clearTimeout(S.prepTimer)
    if (S.handoff) {
      if (S.video.readyState < 3) return // the 'playing' event retries
      playBlended(S.handoff.depth)
      return
    }
    const tt = Math.max(0, pathMs())
    const near = (m) => Math.abs(m - tt) <= 150
    if (!(S.prepared && near(S.prepared.ms))) {
      // Not synced to where the ball is: hold the video, sync the rail, resume.
      S.holding = true
      S.selfPause = true
      S.video.pause()
      let ok = false
      try {
        if (S.inflight && near(S.inflight.ms)) {
          showSync(1)
          try {
            ok = await S.inflight.promise
          } finally {
            showSync(-1)
          }
        } else {
          ok = await prepare(pathMs(), true)
        }
      } finally {
        S.holding = false
        S.selfPause = false
      }
      if (ok && S.enabled && !S.scrubbing) S.video.play().catch(() => {})
      else if (S.enabled && !S.scrubbing && S.video.paused) schedulePrepare(true)
      return
    }
    S.playing = true
    const t2 = pathMs()
    if (t2 < 0) {
      S.waitStart = true
    } else {
      sendPlay(Math.round(t2))
    }
    startTick()
  }

  /** Call just before switching videos, while the old path is still loaded. */
  function handoff() {
    if (!S.enabled || !S.video || !canSend() || S.crossing) return
    if (S.playing && S.mk.length) S.handoff = { depth: depthAt(pathMs()) }
    else if (S.video.ended && S.endDepth !== null) S.handoff = { depth: S.endDepth }
  }

  /**
   * After a manual switch: start the new path without homing, joining it with
   * one eased move from depth `from`.
   */
  function playBlended(from) {
    S.handoff = null
    const t0 = Math.max(0, Math.round(pathMs()))
    const len = Math.round(300 + 700 * Math.abs(from - depthAt(t0 + 300)))
    S.gen++
    S.base = S.mv
    S.mv = [
      { ms: t0, d: from, ot: 0, oe: 0, a: 0 },
      { ms: t0 + len, d: depthAt(t0 + len), ot: TRANS_MAP[1], oe: 2, a: 0 },
      ...S.base.filter((m) => m.ms > t0 + len),
    ]
    send(pCmd(CMD.PAUSE))
    send(pCmd(CMD.RESET))
    let k = 0
    for (; k <= LOOKAHEAD && k < S.mv.length; k++) send(movePkt(S.mv[k]))
    S.next = k
    S.playing = true
    // No low-acceleration ramp: changing it makes the firmware stop the motor
    send(pU32(CMD.SET_GLOBAL_ACCELERATION, Math.min(getConfig().maxAccel, 2147483647)))
    send(pPlay(t0))
    S.clock = { ms: t0, wall: performance.now() }
    startTick()
  }

  // ── Seamless auto-advance ────────────────────────────────────────────────
  // The next video's moves are appended to the running timeline, so the device
  // never pauses or resets. "Device time" = the new path's time + S.shift.

  /** Build another path's markers and moves without touching the current ones. */
  function compilePath(data, peaks) {
    const { mk, mv } = S
    let pk = Array.isArray(peaks) && peaks.length ? peaks : null
    if (!pk) {
      const frames = Math.max(...Object.keys(data).map(Number)) + 1
      pk = derivePeaks(buildPath(data, frames))
    }
    const peaksMs = pk.map((f) => Math.round((f / 60) * 1000))
    if (useDh()) buildDhMoves(peaksMs)
    else buildMoves(data)
    const out = { mk: S.mk, mv: S.mv, peaksMs }
    S.mk = mk
    S.mv = mv
    return out
  }

  function depthIn(mk, ms) {
    const current = S.mk
    S.mk = mk
    const d = depthAt(ms)
    S.mk = current
    return d
  }

  function dropNext() {
    if (!S.upNext) return
    S.mv = S.mv.slice(0, S.upNext.at)
    S.next = Math.min(S.next, S.mv.length)
    S.upNext = null
  }

  /**
   * `next` = {data, peaks, offsetSecs, key} of the video that will start the
   * moment this one ends, or null if none will. Safe to call repeatedly.
   */
  function queueNext(next) {
    if (S.crossing) return
    if (!next) return dropNext()
    if (!S.enabled || !S.playing || S.waitStart || !S.mk.length) return
    if (S.upNext && S.upNext.data === next.data) return
    if (!Number.isFinite(S.video.duration)) return
    dropNext()
    const global = getConfig().offsetMs
    const curLead = global + S.videoOffsetMs - S.getOffsetSecs() * 1000
    const nextLead = global + (Number(readOffsets()[next.key]) || 0) - next.offsetSecs * 1000
    const end = Math.round(S.video.duration * 1000 + curLead + S.shift)
    const path = compilePath(next.data, next.peaks)
    const shift = Math.round(end - nextLead)
    const endDepth = depthAt(end - S.shift)
    const start = Math.max(0, Math.round(nextLead))
    const gap = Math.abs(depthIn(path.mk, start) - endDepth)

    if (!S.base) S.base = S.mv
    S.mv = S.mv.filter((m) => m.ms < end)
    const at = S.mv.length
    S.next = Math.min(S.next, at)
    S.mv.push({ ms: end, d: endDepth, ot: 0, oe: 0, a: 0 })
    let from = start
    if (gap > 0.02) {
      // Paths don't meet: one eased move onto the next one
      from = start + Math.round(300 + 700 * gap)
      S.mv.push({ ms: from + shift, d: depthIn(path.mk, from), ot: TRANS_MAP[1], oe: 2, a: 0 })
    }
    for (const m of path.mv)
      if (m.ms > from && m.ms + shift > end) S.mv.push({ ...m, ms: m.ms + shift })
    S.upNext = { ...path, data: next.data, shift, at }
  }

  /** The new path has loaded: it is already in the stream, just switch to it. */
  function adoptNext() {
    const n = S.upNext
    S.upNext = null
    S.dataRef = n.data
    S.mk = n.mk
    S.base = n.mv
    S.peaksMs = n.peaksMs
    S.shift = n.shift
    S.adopted = true
  }

  /** The video ended with the next path queued: keep the device running. */
  function beginCrossing() {
    S.crossing = true
    S.adopted = false
    clearTimeout(S.crossTimer)
    // Nothing followed after all: stop as usual
    S.crossTimer = setTimeout(() => S.crossing && haltDevice(), 1500)
  }

  /**
   * Feeding the move queue must not stall when the tab is in the background:
   * browsers throttle main-thread timers there (down to ~1/min after a few
   * minutes) but a Worker's timer keeps running. Falls back to setInterval.
   */
  function makeTicker(cb, ms) {
    try {
      const url = URL.createObjectURL(
        new Blob([`setInterval(() => postMessage(0), ${ms})`], {
          type: 'text/javascript',
        }),
      )
      const w = new Worker(url)
      w.onmessage = cb
      return () => {
        w.terminate()
        URL.revokeObjectURL(url)
      }
    } catch {
      const id = setInterval(cb, ms)
      return () => clearInterval(id)
    }
  }
  function startTick() {
    if (S.tick) return
    S.tick = makeTicker(onTick, 25)
  }
  function stopTick() {
    if (S.tick) S.tick()
    S.tick = null
  }

  function onTick() {
    if (!S.playing || S.stalled || !canSend()) return
    if (S.crossing) {
      const v = S.video
      if (!S.adopted || v.paused || v.ended || v.readyState < 3) return
      S.crossing = false
      clearTimeout(S.crossTimer)
      // Line the device clock up with the new video (does not stop the motor)
      const now = pathMs() + S.shift
      send(pPlay(Math.max(0, Math.round(now))))
      S.clock = { ms: now, wall: performance.now() }
    }
    const t = pathMs() + S.shift
    if (S.waitStart) {
      if (t >= 0) {
        S.waitStart = false
        sendPlay(Math.round(t))
      }
      return
    }
    // Device and video run on separate clocks; once a second, make sure they
    // still agree and re-issue PLAY at the video's time if they have drifted.
    const now = performance.now()
    if (S.clock && now - S.lastDriftCheck > 1000) {
      S.lastDriftCheck = now
      if (S.video.playbackRate === 1) {
        const deviceMs = S.clock.ms + (now - S.clock.wall)
        if (Math.abs(t - deviceMs) > DRIFT_MS) {
          send(pPlay(Math.round(t)))
          S.clock = { ms: t, wall: now }
        }
      }
    }
    const cur = cascadeIdx(t)
    while (S.next < S.mv.length && S.next <= cur + LOOKAHEAD) {
      send(movePkt(S.mv[S.next]))
      S.next++
    }
  }

  // ── Video events ───────────────────────────────────────────────────────────
  function wireVideo(v) {
    v.addEventListener('play', () => {
      if (S.enabled) startPlay()
    })
    v.addEventListener('pause', () => {
      if (!S.enabled || S.selfPause || S.scrubbing) return
      if (v.paused) S.handoff = null
      if (v.ended && S.playing && S.upNext) return beginCrossing()
      if (S.crossing) return
      // A video reaching its end fires 'pause' first: note where the rail is
      if (v.ended) S.endDepth = S.playing && S.mk.length ? depthAt(pathMs()) : null
      haltDevice()
      schedulePrepare(false)
    })
    v.addEventListener('seeking', () => {
      S.handoff = null
      if (S.enabled && !S.selfPause) haltDevice()
    })
    v.addEventListener('seeked', () => {
      if (S.enabled && v.paused && !S.selfPause && !S.scrubbing)
        schedulePrepare(true)
    })
    v.addEventListener('ended', () => {
      if (S.enabled && !S.crossing) haltDevice()
    })
    v.addEventListener('waiting', () => {
      if (S.enabled && S.playing && !S.stalled && !S.crossing) {
        S.stalled = true
        S.clock = null
        send(pCmd(CMD.PAUSE))
      }
    })
    v.addEventListener('playing', () => {
      if (S.enabled && S.handoff) startPlay()
      if (S.enabled && S.stalled) {
        S.stalled = false
        const t = pathMs() + S.shift
        if (t >= 0) sendPlay(Math.round(t))
        else S.waitStart = true
      }
    })
    v.addEventListener('loadedmetadata', () => schedulePrepare(true))
  }

  /** Progress-bar scrubbing: the rail stays still until the user lets go. */
  function wireScrub() {
    const pw = document.getElementById('progressWrap')
    if (!pw) return
    const begin = () => {
      if (!S.enabled) return
      S.scrubbing = true
      clearTimeout(S.prepTimer)
      haltDevice()
    }
    const end = () => {
      if (!S.scrubbing) return
      S.scrubbing = false
      if (!S.enabled) return
      if (S.video.seeking) return // the seeked/play events finish the job
      if (S.video.paused) schedulePrepare(true)
      else startPlay()
    }
    pw.addEventListener('mousedown', begin)
    pw.addEventListener('touchstart', begin, { passive: true })
    document.addEventListener('mouseup', end)
    document.addEventListener('touchend', end)
    document.addEventListener('touchcancel', end)
  }

  /**
   * Arrow-key seeking: keep the rail still until the presses stop, so skipping
   * through a section does not move it. Each press restarts the grace period.
   * The video keeps playing meanwhile.
   */
  function wireKeySeek() {
    const onKey = (e) => {
      if (e.code !== 'ArrowLeft' && e.code !== 'ArrowRight') return
      // Same exclusions as the player's own arrow-key handler
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return
      if (e.target.closest && e.target.closest('.player-menu')) return
      if (!S.enabled) return
      // If we paused the video to sync, the user was playing: let it carry on
      const resume = S.holding
      clearTimeout(S.graceTimer)
      S.graceTimer = setTimeout(endGrace, KEY_SEEK_GRACE_MS)
      haltDevice()
      if (resume) S.video.play().catch(() => {})
    }
    // Capture phase: must run before the player changes video.currentTime
    document.addEventListener('keydown', onKey, true)
  }

  function endGrace() {
    S.graceTimer = null
    if (!S.enabled || S.scrubbing) return
    if (S.video.seeking) return // the seeked/play events finish the job
    if (S.video.paused) schedulePrepare(true)
    else startPlay()
  }

  function setEnabled(on) {
    S.enabled = on
    if (on) S.note = ''
    try {
      sessionStorage.setItem('bx_ossm_on', on ? '1' : '0')
    } catch {}
    if (on) {
      ensureSocket()
      if (S.video && !S.video.paused) startPlay()
      else schedulePrepare(true)
    } else {
      haltDevice()
      send(pU32(CMD.HOMING, 0)) // park at min before letting go
      setTimeout(() => {
        if (!S.enabled) closeSocket()
      }, 250)
    }
    updateBtn()
  }

  // ── UI (lives in the player's gear menu) ───────────────────────────────────
  const UI = { built: false, status: null, off: null, offHint: null }

  function statusText() {
    if (S.note) return 'In use by another tab'
    if (!S.enabled) return 'Off'
    if (!S.ws || S.ws.readyState !== 1) return 'Connecting to relay…'
    if (!S.deviceUp) return 'Relay connected — no OSSM found'
    return 'Connected'
  }

  /** Repaint status text + gear dot (does NOT repaint the whole menu). */
  function paintStatus() {
    if (UI.status) {
      UI.status.textContent = statusText()
      UI.status.className =
        'pm-status ' + (S.enabled && S.deviceUp ? 'ok' : S.enabled ? 'warn' : '')
    }
    const gear = document.getElementById('btnSettings')
    if (gear) {
      gear.classList.toggle('has-dot', S.enabled)
      gear.classList.toggle('dot-ok', S.enabled && S.deviceUp)
    }
  }

  function updateBtn() {
    paintStatus()
    if (window.PlayerMenu) window.PlayerMenu.refresh() // repaints toggles + hooks
  }

  function updateOffsetUI() {
    if (!UI.off) return
    const v = S.videoOffsetMs
    UI.off.textContent = `${v > 0 ? '+' : ''}${v} ms`
    const g = getConfig().offsetMs
    UI.offHint.textContent =
      'Saved for this video. + = OSSM moves earlier.' +
      (g ? ` (Global offset ${g > 0 ? '+' : ''}${g} ms also applies.)` : '')
  }

  // [config key, label, min, max, nudge step, only shown in DH mode]
  const OSSM_FIELDS = [
    ['rangeMin', 'Range min (%)', 0, 100, 5, false],
    ['rangeMax', 'Range max (%)', 0, 100, 5, false],
    ['maxSpeed', 'Max speed (steps/s)', 100, Infinity, 1000, false],
    ['dhStrokeMs', 'DH stroke time (ms)', 20, 2000, 10, true],
  ]
  const snap = (v, step, dir) =>
    dir > 0
      ? v % step === 0 ? v + step : Math.ceil(v / step) * step
      : v % step === 0 ? v - step : Math.floor(v / step) * step

  function addOssmMenu() {
    if (!window.PlayerMenu || UI.built) return
    UI.built = true
    window.PlayerMenu.addToggle({
      section: 'OSSM',
      order: 10,
      label: 'Enable OSSM',
      get: () => S.enabled,
      set: (on) => setEnabled(on),
    })

    const body = document.createElement('div')
    body.className = 'pm-ossm'
    body.innerHTML = '<div class="pm-status" id="ossmStatus"></div>'
    const fields = [] // {inp, key, row, dhOnly}
    for (const [key, label, min, max, step, dhOnly] of OSSM_FIELDS) {
      const row = document.createElement('div')
      row.className = 'pm-offset-row'
      row.innerHTML =
        `<span class="pm-label">${label}</span><span class="pm-nudge">` +
        '<button type="button">−</button>' +
        '<input type="number" step="any" class="pm-input">' +
        '<button type="button">+</button></span>'
      const inp = row.querySelector('input')
      const [dn, up] = row.querySelectorAll('button')
      const commit = (raw) => {
        const c = getConfig()
        let v = parseFloat(raw)
        if (Number.isNaN(v)) v = c[key]
        v = clamp(v, min, max)
        if (key === 'rangeMin') v = Math.min(v, c.rangeMax)
        if (key === 'rangeMax') v = Math.max(v, c.rangeMin)
        setConfig({ [key]: v })
        inp.value = String(v)
        if (key === 'dhStrokeMs') scheduleDhRebuild()
        else scheduleLive()
      }
      inp.addEventListener('change', () => commit(inp.value))
      dn.addEventListener('click', () => commit(snap(parseFloat(inp.value) || 0, step, -1)))
      up.addEventListener('click', () => commit(snap(parseFloat(inp.value) || 0, step, 1)))
      body.appendChild(row)
      fields.push({ inp, key, row, dhOnly })
    }

    const off = document.createElement('div')
    off.innerHTML =
      '<div class="pm-offset-row"><span class="pm-label">Sync offset</span>' +
      '<span class="pm-nudge"><button type="button" id="ossmOffMinus" title="OSSM later">−</button>' +
      '<span class="pm-val" id="ossmOffVal"></span>' +
      '<button type="button" id="ossmOffPlus" title="OSSM earlier">+</button></span>' +
      '<button type="button" class="pm-link" id="ossmOffReset">Reset</button></div>' +
      '<div class="pm-hint" id="ossmOffHint"></div>'
    body.appendChild(off)
    window.PlayerMenu.addCustom('OSSM', body)

    UI.status = body.querySelector('#ossmStatus')
    UI.off = body.querySelector('#ossmOffVal')
    UI.offHint = body.querySelector('#ossmOffHint')
    body.querySelector('#ossmOffMinus').addEventListener('click', () => nudgeOffset(-10))
    body.querySelector('#ossmOffPlus').addEventListener('click', () => nudgeOffset(10))
    body.querySelector('#ossmOffReset').addEventListener('click', resetVideoOffset)

    const paint = () => {
      body.hidden = !S.enabled // all OSSM settings hide while OSSM is off
      const c = getConfig()
      for (const f of fields) {
        if (document.activeElement !== f.inp) f.inp.value = String(c[f.key])
        f.row.hidden = f.dhOnly && !useDh()
      }
      updateOffsetUI()
      paintStatus()
    }
    window.PlayerMenu.onRefresh(paint)
    paint()
  }

  // ── Hooks into player-core.js ──────────────────────────────────────────────
  const markerByPath = new WeakMap()

  if (typeof window.buildPath === 'function') {
    const origBuildPath = window.buildPath
    window.buildPath = function (markerData, totalFrames) {
      const path = origBuildPath.apply(this, arguments)
      if (path && typeof path === 'object') markerByPath.set(path, markerData)
      return path
    }
  }

  if (typeof window.createPlayerEngine === 'function') {
    const origCreate = window.createPlayerEngine
    window.createPlayerEngine = function (opts) {
      const engine = origCreate.apply(this, arguments)

      let offset = typeof opts.offsetSecs === 'number' ? opts.offsetSecs : 0
      S.video = opts.video
      S.getOffsetSecs = () => offset

      const origSetOffset = engine.setOffset
      engine.setOffset = function (secs) {
        offset = Number.isFinite(secs) ? secs : 0
        return origSetOffset.apply(this, arguments)
      }
      const origLoad = engine.loadBxData
      engine.loadBxData = function (path, frames, effects, peaks) {
        setPath(markerByPath.get(path) || null, peaks, path)
        return origLoad.apply(this, arguments)
      }

      wireVideo(opts.video)
      wireScrub()
      wireKeySeek()
      addOssmMenu()
      let on = getConfig().enabled
      try {
        const ss = sessionStorage.getItem('bx_ossm_on')
        if (ss !== null) on = ss === '1'
      } catch {}
      if (on) setEnabled(true)

      return engine
    }
  }

  // Best effort: stop the motor if the tab closes mid-stroke.
  window.addEventListener('pagehide', () => {
    // Only the tab that actually drives the device may pause it; a background
    // tab closing must not interrupt the one that is playing.
    if (S.enabled && !S.idle && S.hasControl && S.ws && S.ws.readyState === 1) {
      try {
        S.ws.send(pCmd(CMD.PAUSE))
      } catch {}
    }
  })

  // ── Settings-page preview ──────────────────────────────────────────────────
  function waitFor(cond, ms) {
    return new Promise((resolve) => {
      const t0 = Date.now()
      const iv = setInterval(() => {
        if (cond()) {
          clearInterval(iv)
          resolve(true)
        } else if (Date.now() - t0 > ms) {
          clearInterval(iv)
          resolve(false)
        }
      }, 50)
    })
  }

  /**
   * Move the rail to its min or max (per the supplied, possibly unsaved,
   * settings) at the syncing speed. Resolves {ok, reason}.
   */
  async function preview(which, override) {
    const c = { ...getConfig(), ...(override || {}) }
    await ensureSocket(true)
    if (!(await waitFor(() => S.ws && S.ws.readyState === 1, 3000)))
      return { ok: false, reason: 'Could not reach the OSSM relay.' }
    if (!(await waitFor(() => canSend(), 3000)))
      return { ok: false, reason: 'No OSSM connected to the relay.' }
    send(pU32(CMD.SET_SPEED_LIMIT, Math.min(c.maxSpeed, 200000)))
    send(pU32(CMD.SET_GLOBAL_ACCELERATION, Math.min(c.maxAccel, 2147483647)))
    send(pRange(0, Math.round(clamp(c.rangeMin, 0, 100) * 100)))
    send(pRange(1, Math.round(clamp(c.rangeMax, 0, 100) * 100)))
    send(pU32(CMD.SET_HOMING_SPEED, c.homingSpeed))
    S.inited = false // saved settings get re-applied on the next init
    send(pU32(CMD.HOMING, which === 'max' ? 10000 : 0))
    clearTimeout(S.previewTimer)
    S.previewTimer = setTimeout(() => {
      if (!S.enabled) closeSocket()
    }, 10000)
    return { ok: true }
  }

  // Non-player pages: while OSSM is enabled, park the rail at its minimum.
  function bootIdle() {
    if (document.getElementById('playerLayout')) return
    if (document.body.hasAttribute('data-ossm-control')) return // that page drives the rail
    let on = getConfig().enabled
    try {
      const ss = sessionStorage.getItem('bx_ossm_on')
      if (ss !== null) on = ss === '1'
    } catch {}
    if (!on) return
    S.enabled = true
    S.idle = true
    ensureSocket()
  }
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', bootIdle)
  else bootIdle()

  window.BxOssm = { getConfig, setConfig, CFG_DEFAULTS, preview, setVideoKey, handoff, queueNext }
})()
