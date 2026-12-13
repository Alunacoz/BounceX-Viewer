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
  }
  const RAMP_ACCEL = 60000 // Sauce app drops accel for 0.8 s after PLAY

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
    btn: null,
  }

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

  function setPath(markerData) {
    if (markerData === S.dataRef) return // same path (e.g. rebuilt after metadata load)
    S.dataRef = markerData || null
    haltDevice()
    S.mk = []
    S.mv = []
    if (markerData) {
      try {
        buildMoves(markerData)
      } catch (e) {
        console.warn('[ossm] could not build moves:', e)
      }
      schedulePrepare()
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
    (S.video.currentTime - S.getOffsetSecs()) * 1000 + getConfig().offsetMs

  // ── Socket ─────────────────────────────────────────────────────────────────
  const canSend = () => !!(S.ws && S.ws.readyState === 1 && S.deviceUp)
  function send(b) {
    if (canSend()) S.ws.send(b)
  }

  async function ensureSocket() {
    if (S.ws || !S.enabled) return
    const cfg = window._bxConfigP ? await window._bxConfigP : null
    if (S.ws || !S.enabled) return
    const port = (cfg && cfg.ossmPort) || 8008
    const ws = new WebSocket(`ws://${location.hostname}:${port}/browser`)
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
    send(pU32(CMD.SET_SPEED_LIMIT, c.maxSpeed))
    send(pU32(CMD.SET_GLOBAL_ACCELERATION, c.maxAccel))
    send(pRange(0, Math.round(clamp(c.rangeMin, 0, 100) * 100)))
    send(pRange(1, Math.round(clamp(c.rangeMax, 0, 100) * 100)))
    send(pU32(CMD.SET_HOMING_SPEED, c.homingSpeed))
  }

  function onDeviceReady() {
    if (!S.enabled || !canSend()) return
    if (!S.inited) {
      sendInit()
      S.inited = true
    }
    if (S.video && !S.video.paused) startPlay()
    else schedulePrepare()
  }

  function onDeviceLost() {
    S.inited = false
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

  function haltDevice() {
    S.gen++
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

  /** Home to the path depth at `ms` and pre-load the move queue. */
  async function prepare(ms) {
    const g = ++S.gen
    stopTick()
    S.playing = false
    S.prepared = null
    if (!canSend() || !S.mv.length) return false
    const target = Math.max(0, ms)
    send(pCmd(CMD.PAUSE))
    send(pCmd(CMD.RESET))
    const homed = waitHoming(20000)
    send(pU32(CMD.HOMING, posOf(depthAt(target))))
    const ok = await homed
    if (g !== S.gen || !ok || !canSend()) return false
    const c = cascadeIdx(target)
    send(movePkt(S.mv[c]))
    let k = c + 1
    for (; k <= c + LOOKAHEAD && k < S.mv.length; k++) send(movePkt(S.mv[k]))
    S.next = k
    S.prepared = { ms: target }
    return true
  }

  function schedulePrepare() {
    clearTimeout(S.prepTimer)
    if (!S.enabled || !S.video) return
    S.prepTimer = setTimeout(() => {
      if (S.enabled && S.video.paused && !S.playing && canSend()) prepare(pathMs())
    }, 250)
  }

  function sendPlay(ms) {
    send(pU32(CMD.SET_GLOBAL_ACCELERATION, RAMP_ACCEL))
    send(pPlay(Math.max(0, ms)))
    clearTimeout(S.accelTimer)
    S.accelTimer = setTimeout(() => {
      if (S.playing) send(pU32(CMD.SET_GLOBAL_ACCELERATION, getConfig().maxAccel))
    }, 800)
  }

  async function startPlay() {
    if (!S.enabled || !canSend() || !S.mv.length) return
    clearTimeout(S.prepTimer)
    if (S.playing) return
    const t = pathMs()
    const fresh = S.prepared && Math.abs(S.prepared.ms - Math.max(0, t)) <= 150
    if (!fresh) {
      // Hold the video while the rail homes, then resume (as the Sauce app does).
      S.selfPause = true
      S.video.pause()
      const g = S.gen + 1
      const ok = await prepare(pathMs())
      S.selfPause = false
      if (ok && S.gen === g && S.enabled) S.video.play().catch(() => {})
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

  function startTick() {
    if (S.tick) return
    S.tick = setInterval(onTick, 25)
  }
  function stopTick() {
    if (S.tick) clearInterval(S.tick)
    S.tick = null
  }

  function onTick() {
    if (!S.playing || S.stalled || !canSend()) return
    const t = pathMs()
    if (S.waitStart) {
      if (t >= 0) {
        S.waitStart = false
        sendPlay(Math.round(t))
      }
      return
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
      if (!S.enabled || S.selfPause) return
      haltDevice()
      schedulePrepare()
    })
    v.addEventListener('seeking', () => {
      if (S.enabled && !S.selfPause) haltDevice()
    })
    v.addEventListener('seeked', () => {
      if (S.enabled && v.paused && !S.selfPause) schedulePrepare()
    })
    v.addEventListener('ended', () => {
      if (S.enabled) haltDevice()
    })
    v.addEventListener('waiting', () => {
      if (S.enabled && S.playing && !S.stalled) {
        S.stalled = true
        send(pCmd(CMD.PAUSE))
      }
    })
    v.addEventListener('playing', () => {
      if (S.enabled && S.stalled) {
        S.stalled = false
        const t = pathMs()
        if (t >= 0) sendPlay(Math.round(t))
        else S.waitStart = true
      }
    })
    v.addEventListener('loadedmetadata', () => schedulePrepare())
  }

  // ── UI ─────────────────────────────────────────────────────────────────────
  function updateBtn() {
    const b = S.btn
    if (!b) return
    let text = 'ossm: off'
    if (S.enabled) {
      if (!S.ws || S.ws.readyState !== 1) text = 'ossm: connecting…'
      else if (!S.deviceUp) text = 'ossm: no device'
      else text = 'ossm: on'
    }
    b.textContent = text
    b.classList.toggle('active', S.enabled && S.deviceUp)
  }

  function setEnabled(on) {
    S.enabled = on
    try {
      sessionStorage.setItem('bx_ossm_on', on ? '1' : '0')
    } catch {}
    if (on) {
      ensureSocket()
      if (S.video && !S.video.paused) startPlay()
      else schedulePrepare()
    } else {
      haltDevice()
      closeSocket()
    }
    updateBtn()
  }

  function injectButton() {
    if (document.getElementById('ossmBtn')) return
    const anchor = document.getElementById('bxSelectWrap')
    if (!anchor) return
    const b = document.createElement('button')
    b.className = 'overlay-toggle-btn'
    b.id = 'ossmBtn'
    b.title = 'Sync an OSSM (via OSSM Sauce firmware) to this video'
    b.addEventListener('click', () => setEnabled(!S.enabled))
    anchor.parentNode.insertBefore(b, anchor)
    S.btn = b
    updateBtn()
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
        offset = typeof secs === 'number' && secs > 0 ? secs : 0
        return origSetOffset.apply(this, arguments)
      }
      const origLoad = engine.loadBxData
      engine.loadBxData = function (path) {
        setPath(markerByPath.get(path) || null)
        return origLoad.apply(this, arguments)
      }

      wireVideo(opts.video)
      injectButton()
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
    if (S.enabled && S.ws && S.ws.readyState === 1) {
      try {
        S.ws.send(pCmd(CMD.PAUSE))
      } catch {}
    }
  })

  window.BxOssm = { getConfig, setConfig, CFG_DEFAULTS }
})()
