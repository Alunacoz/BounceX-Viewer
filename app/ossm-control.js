/**
 * OSSM page: Position and Loop modes, ported from the OSSM Sauce app.
 * Uses the same relay and saved settings as video playback (ossm.js).
 */
;(function () {
  'use strict'
  const $ = (id) => document.getElementById(id)
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x))
  const CMD = { LOOP: 2, POSITION: 3, PLAY: 5, PAUSE: 6, RESET: 7, HOMING: 8, SPEED: 10, ACCEL: 11, RANGE: 12, HOME_SPEED: 13, SMOOTH: 15 }
  const MODE = { position: 3, loop: 4 } // firmware MovementMode
  const cfg = () => ({ loopMinSecs: 0.2, loopMaxSecs: 6, smoothing: 12, ...BxOssm.getConfig() })

  let ws = null, deviceUp = false, mode = 'position'
  let running = false, paused = false, homing = null, gen = 0, note = ''
  let held = false, pausedAt = 0, freezeTimer = null // held: paused mid-motion, resumable in place
  let bpmTimer = null // typed tempo waiting for the typing to stop

  // ── Transport ──
  const ready = () => ws && ws.readyState === 1 && deviceUp
  /** parts: [byteCount, value] pairs after the command byte (little-endian). */
  function send(cmd, ...parts) {
    if (!ready()) return
    const v = new DataView(new ArrayBuffer(1 + parts.reduce((n, p) => n + p[0], 0)))
    v.setUint8(0, cmd)
    let o = 1
    for (const [size, value] of parts) {
      v['setUint' + size * 8](o, value, true)
      o += size
    }
    ws.send(v.buffer)
  }
  const depth = (d) => Math.round(clamp(cfg().invert ? 1 - d : d, 0, 1) * 10000)

  async function connect() {
    const c = await window._bxConfigP
    ws = new WebSocket(`ws://${location.hostname}:${(c && c.ossmPort) || 8008}/browser`)
    ws.binaryType = 'arraybuffer'
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') {
        const m = JSON.parse(e.data)
        if (m.type === 'status') {
          deviceUp = !!m.device
          if (!deviceUp) reset()
        } else if (m.type === 'preempted') reset('Another tab took control')
      } else {
        const b = new Uint8Array(e.data)
        if (b[0] === 0 && b[1] === CMD.HOMING && homing) homing()
        if (b[0] === 0 && b[1] === 9) reset() // device reconnected
      }
      paint()
    }
    ws.onclose = () => {
      deviceUp = false
      reset()
      setTimeout(connect, 2000)
    }
  }

  function sendLimits() {
    const c = cfg()
    // Above 200000 steps/s the motor library rejects the speed; the firmware reads signed 32-bit
    send(CMD.SPEED, [4, Math.min(c.maxSpeed, 200000)])
    send(CMD.ACCEL, [4, Math.min(c.maxAccel, 2147483647)])
    send(CMD.RANGE, [1, 0], [2, c.rangeMin * 100])
    send(CMD.RANGE, [1, 1], [2, c.rangeMax * 100])
    send(CMD.HOME_SPEED, [4, c.homingSpeed])
  }

  /** Forget all motion state. Sends nothing. */
  function reset(why = '') {
    gen++
    clearTimeout(bpmTimer)
    running = false
    paused = false
    homing = null
    note = why
    pos.target = pos.value = 0
    for (const s of sides) s.target = s.value = 0
    lastLoop = ''
    looping = false
    paint()
  }
  /** Instant stop that forgets the speed (Esc, leaving the page). */
  function stop() {
    send(CMD.PAUSE)
    reset()
  }

  /**
   * Stop the rail where it is and remember everything (Space).
   * The firmware's PAUSE alone lets the motor finish its current stroke, so
   * first cap the speed at 1 step/s while it is still running that stroke.
   */
  function pause() {
    gen++
    clearTimeout(bpmTimer)
    held = running // false during homing, which the firmware cannot interrupt
    running = false
    homing = null
    paused = true
    pausedAt = performance.now()
    send(CMD.SPEED, [4, 1])
    // Position mode only applies a new speed while a move is active
    if (held && mode === 'position') send(CMD.SMOOTH, [4, 100], [2, pos.sent], [1, 0], [1, 0], [1, 0])
    // Give the firmware loop time to apply the cap before it goes idle
    freezeTimer = setTimeout(() => send(CMD.PAUSE), 50)
    note = 'Paused. Space resumes, Esc clears.'
    paint()
  }

  /** Continue from where the rail stopped: no homing, same speed and stroke clock. */
  function resume() {
    if (!ready()) return
    if (!held) return arm(true)
    clearTimeout(freezeTimer)
    paused = false
    running = true
    note = ''
    sendLimits()
    if (mode === 'loop' && looping) {
      // PLAY without a time keeps the firmware's saved stroke phase and time
      send(CMD.PLAY, [1, MODE.loop])
      phaseAt += performance.now() - pausedAt
      sendLoop() // only sends if something changed while paused
    }
    pos.sent = null
    paint()
  }

  /**
   * Send limits, move to the start point, then run. `resume` keeps the loop
   * speed from before a pause; any other start eases in from zero.
   */
  async function arm(resume = false) {
    if (!ready() || running || homing) return
    const g = ++gen
    clearTimeout(freezeTimer)
    if (paused && !resume) {
      for (const s of sides) s.value = 0
      lastLoop = ''
      looping = false
    }
    paused = held = false
    const start = depth(mode === 'position' ? pos.value : 0)
    note = 'Moving to start…'
    sendLimits()
    send(CMD.PAUSE)
    send(CMD.RESET)
    const done = new Promise((r) => (homing = () => r(true)))
    paint()
    send(CMD.HOMING, [4, start])
    const ok = await Promise.race([done, new Promise((r) => setTimeout(r, 20000, false))])
    if (g !== gen) return
    if (!ok) return reset('Homing timed out')
    homing = null
    note = ''
    running = true
    pos.sent = start
    paint()
  }

  // ── Pads ──
  /** Vertical pad, 0 (bottom) to 1 (top). */
  function makePad(id, onInput) {
    const el = $(id)
    const p = { target: 0, value: 0, held: false, fill: el.querySelector('i'), ghost: el.querySelector('b') }
    const move = (e) => {
      const r = el.getBoundingClientRect()
      const v = clamp((r.bottom - e.clientY) / r.height, 0, 1)
      p.target = v < 0.03 ? 0 : v > 0.97 ? 1 : v
      if (onInput) onInput(p)
      if (p.target > 0 || p === pos) arm()
    }
    el.onpointerdown = (e) => {
      el.setPointerCapture(e.pointerId)
      p.held = true
      move(e)
    }
    el.onpointermove = (e) => p.held && move(e)
    el.onpointerup = el.onpointercancel = () => (p.held = false)
    return p
  }
  const pos = makePad('posPad')
  let linked = true
  const mirror = (p) => {
    const both = linked ? sides : [p]
    for (const s of both) {
      s.target = p.target
      // Lowered while stopped: never start faster than the pad now shows
      if (!running) s.value = Math.min(s.value, s.target)
      if (s.target === 0) s.value = 0 // bottom = stop now, no easing
    }
    if (p.target === 0 && running) sendLoop()
  }
  $('link').onclick = () => {
    linked = !linked
    $('link').classList.toggle('active', linked)
    $('link').setAttribute('aria-pressed', linked)
    $('link').title = linked ? 'In and Out locked together' : 'In and Out move separately'
    $('shackle').setAttribute('d', linked ? 'M8 11V7a4 4 0 0 1 8 0v4' : 'M8 11V7a4 4 0 0 1 8 -1')
  }
  const sides = [makePad('inPad', mirror), makePad('outPad', mirror)]

  // ── Loop ──
  let lastLoop = '', lastLoopAt = 0, looping = false
  let device = [1000, 1000], phase = 0, phaseAt = 0 // mirror of the firmware's loop clock
  const secs = (v) => {
    const c = cfg()
    return c.loopMaxSecs - v * (c.loopMaxSecs - c.loopMinSecs)
  }
  const shape = (n) => [Number($(n + 'Trans').value), Number($(n + 'Ease').value)]
  function sendLoop() {
    const on = sides.every((s) => s.value > 0.005)
    if (!running || !on) {
      if (looping) send(CMD.PAUSE)
      looping = false
      lastLoop = ''
      return
    }
    let phases = ['in', 'out'].map((n, i) => [Math.round(secs(sides[i].value) * 1000), ...shape(n)])
    // Firmware always strokes phase 1 to range max, so inverting swaps the phases
    if (cfg().invert) phases.reverse()
    const key = JSON.stringify(phases)
    if (key === lastLoop) return
    lastLoop = key
    const part = ([ms, t, e], d) => [[4, ms], [2, depth(d)], [1, t], [1, e], [1, 0]]
    send(CMD.LOOP, ...part(phases[0], 1), ...part(phases[1], 0))
    device = phases.map((p) => p[0])
    if (!looping) {
      send(CMD.PLAY, [1, MODE.loop], [4, 0])
      phase = 0
      phaseAt = performance.now()
    }
    looping = true
  }

  // ── Tempo (tapped or typed): one full in + out stroke per beat ──
  /**
   * Aim both sides at `bpm`. A tapped tempo eases in like a pad drag; `now`
   * (typed) changes the speed at once. Starting from a stop always eases in.
   */
  function setBpm(bpm, now = false) {
    const c = cfg()
    const half = clamp(30 / bpm, c.loopMinSecs, c.loopMaxSecs)
    const v = clamp((c.loopMaxSecs - half) / (c.loopMaxSecs - c.loopMinSecs || 1), 0.03, 1)
    for (const s of sides) {
      s.target = v
      if (now && (running || held)) s.value = v
      else if (!running) s.value = Math.min(s.value, v)
    }
    const actual = 30 / secs(v)
    const limited = Math.abs(actual - bpm) > 0.5
    $('bpm').textContent = limited ? `Stroke limit: ${Math.round(actual)} BPM` : `${Math.round(bpm)} BPM`
    // While paused, a typed tempo waits for Space instead of restarting the rail
    if (now && paused && held) $('bpm').textContent += ' on resume'
    else arm()
  }

  function typedBpm() {
    clearTimeout(bpmTimer)
    const bpm = parseFloat($('bpmInput').value)
    if (bpm > 0) setBpm(bpm, true)
  }
  // Applies as soon as the typing stops (so "120" does not pass through 1 and 12)
  $('bpmInput').oninput = () => {
    clearTimeout(bpmTimer)
    bpmTimer = setTimeout(typedBpm, 600)
  }
  // Braces matter: returning false from onkeydown would block the key
  $('bpmInput').onkeydown = (e) => {
    if (e.key === 'Enter' && !e.repeat) typedBpm()
  }

  /** Keep the box showing the tempo the pads are aimed at. */
  let shownTargets = ''
  function showBpm() {
    const key = sides.map((s) => s.target).join()
    if (key === shownTargets || document.activeElement === $('bpmInput')) return
    shownTargets = key
    const on = sides.every((s) => s.target > 0)
    $('bpmInput').value = on ? Math.round(600 / (secs(sides[0].target) + secs(sides[1].target))) / 10 : ''
  }

  let taps = []
  $('tap').onclick = () => {
    const now = performance.now()
    if (taps.length && now - taps[taps.length - 1] > 3000) taps = []
    taps = [...taps, now].slice(-6)
    if (taps.length < 2) return void ($('bpm').textContent = 'Tap again…')
    setBpm((60000 * (taps.length - 1)) / (now - taps[0]))
  }

  // ── 60 Hz tick (same rate as the Sauce app) ──
  let last = performance.now()
  setInterval(() => {
    const now = performance.now()
    const dt = Math.min(0.05, (now - last) / 1000)
    last = now
    if (running && mode === 'position') {
      const sm = cfg().smoothing
      pos.value = sm ? pos.value + (pos.target - pos.value) * Math.min(1, dt * (20.5 - sm)) : pos.target
      const d = depth(pos.value)
      if (d !== pos.sent) {
        // SMOOTH_MOVE, 20 ms: speed follows the real distance left, so it never crawls
        send(CMD.SMOOTH, [4, 20], [2, d], [1, 0], [1, 0], [1, 0])
        pos.sent = d
      }
    }
    if (running && mode === 'loop') {
      // Slow easing toward the chosen speed is the Sauce app's safety feature
      for (const s of sides) {
        s.value += (s.target - s.value) * dt * 0.8
        if (Math.abs(s.target - s.value) < 0.01) s.value = s.target
      }
      if (now - lastLoopAt > 100) {
        lastLoopAt = now
        sendLoop()
      }
    }
    if (mode === 'loop') {
      draw(now)
      showBpm()
    }
    for (const p of [pos, ...sides]) {
      p.fill.style.height = p.value * 100 + '%'
      p.ghost.style.height = p.target * 100 + '%'
    }
    $('posVal').textContent = Math.round(pos.value * 100) + '%'
    ;['In', 'Out'].forEach((n, i) => {
      const v = sides[i].value
      $(n.toLowerCase() + 'Val').textContent = `${n}: ${v > 0.005 ? secs(v).toFixed(2) + 's' : 'OFF'}`
    })
  }, 16)

  // ── Curve preview and easing menus ──
  const TRANS = ['Linear', 'Sine', 'Circ', 'Expo', 'Quad', 'Cubic', 'Quart', 'Quint'] // firmware order
  const GODOT = [0, 1, 8, 5, 4, 7, 3, 2]
  /** Scrolling waveform with a ball at "now", like the player. */
  function draw(now) {
    const c = $('curve'), x = c.getContext('2d')
    if (paused && held) now = pausedAt
    if (looping) while (now - phaseAt > device[phase]) {
      phaseAt += device[phase]
      phase ^= 1
    }
    const inv = cfg().invert
    const inMs = looping ? device[inv ? 1 : 0] : 1000
    const outMs = looping ? device[inv ? 0 : 1] : 1000
    const isIn = (phase === 0) !== !!inv
    const here = looping ? (isIn ? 0 : inMs) + (now - phaseAt) : 0
    const height = (ms) => {
      const total = inMs + outMs
      const m = ((ms % total) + total) % total
      const first = m < inMs
      const [t, e] = shape(first ? 'in' : 'out')
      const y = godotEase(first ? m / inMs : (m - inMs) / outMs, GODOT[t], e)
      return first ? y : 1 - y
    }
    const Y = (ms) => 128 - height(ms) * 116
    x.clearRect(0, 0, 600, 140)
    x.strokeStyle = '#f0b429'
    x.lineWidth = 3
    x.beginPath()
    for (let px = 0; px <= 600; px += 3) x.lineTo(px, Y(here + (px - 300) * 8))
    x.stroke()
    x.fillStyle = '#fff'
    x.beginPath()
    x.arc(300, Y(here), 9, 0, 7)
    x.fill()
  }
  for (const n of ['in', 'out'])
    for (const [kind, names, def] of [['Trans', TRANS, 1], ['Ease', ['In', 'Out', 'In-Out', 'Out-In'], 2]]) {
      const el = $(n + kind)
      names.forEach((label, i) => el.add(new Option(label, i)))
      el.value = def
      el.onchange = () => {
        if (linked) $((n === 'in' ? 'out' : 'in') + kind).value = el.value
      }
    }

  // ── Settings panel ──
  // [key, label, min, max, +/- step]
  const FIELDS = [
    ['maxSpeed', 'Max speed', 100, 9999999999, 1000], ['maxAccel', 'Max acceleration', 100, 9999999999, 10000],
    ['rangeMin', 'Range min %', 0, 100, 5], ['rangeMax', 'Range max %', 0, 100, 5],
    ['homingSpeed', 'Syncing speed', 10, 1e5, 100],
    ['offsetMs', 'Video sync offset (ms, + = earlier)', -5000, 5000, 10],
    ['loopMinSecs', 'Fastest stroke (s)', 0.01, 60, 0.1], ['loopMaxSecs', 'Slowest stroke (s)', 1, 9999, 0.5],
  ]
  function changed(key, value) {
    BxOssm.setConfig({ [key]: value })
    if (running) sendLimits()
    lastLoop = '' // resend the loop so new range / invert take effect
  }
  for (const [key, label, min, max, step] of FIELDS) {
    const row = document.createElement('div')
    row.className = 'f'
    row.innerHTML = `${label}<span class="num-nudge"><button type="button">−</button><input type="number" class="settings-number" step="any" style="width:6.5rem" aria-label="${label}"><button type="button">+</button></span>`
    const inp = row.querySelector('input')
    const [down, up] = row.querySelectorAll('button')
    inp.value = cfg()[key]
    const commit = (raw) => {
      const c = cfg()
      let v = parseFloat(raw)
      v = Number.isNaN(v) ? c[key] : clamp(v, min, max)
      if (key === 'rangeMin') v = Math.min(v, c.rangeMax)
      if (key === 'rangeMax') v = Math.max(v, c.rangeMin)
      if (key === 'loopMinSecs') v = Math.min(v, c.loopMaxSecs)
      if (key === 'loopMaxSecs') v = Math.max(v, c.loopMinSecs)
      inp.value = v
      changed(key, v)
    }
    // Jump to the next round value, as on the Settings page
    const snap = (dir) => {
      const q = (parseFloat(inp.value) || 0) / step
      const n = dir > 0 ? Math.floor(q + 1e-6) + 1 : Math.ceil(q - 1e-6) - 1
      commit(Math.round(n * step * 100) / 100)
    }
    inp.onchange = () => commit(inp.value)
    down.onclick = () => snap(-1)
    up.onclick = () => snap(1)
    $('cfg').appendChild(row)
  }
  $('cfg').insertAdjacentHTML('beforeend', '<label class="f">Invert direction<input type="checkbox" id="invert"></label>')
  $('invert').checked = cfg().invert
  // Flipping direction mid-motion would jump the rail, so stop first
  $('invert').onchange = () => {
    stop()
    changed('invert', $('invert').checked)
  }
  $('smooth').value = cfg().smoothing
  $('smooth').oninput = () => BxOssm.setConfig({ smoothing: Number($('smooth').value) })

  // ── Controls ──
  function paint() {
    $('status').textContent = note || (!deviceUp ? 'No OSSM found' : running ? 'Running' : 'Ready. Drag a pad to begin.')
    for (const m of ['position', 'loop']) $(m).classList.toggle('off', !ready())
  }
  document.querySelectorAll('[data-mode]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.mode === mode) return
      clearTimeout(bpmTimer)
      if (running || homing || paused) stop()
      mode = b.dataset.mode
      for (const m of ['position', 'loop']) $(m).hidden = m !== mode
      document.querySelectorAll('[data-mode]').forEach((x) => x.classList.toggle('active', x === b))
    }
  })
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Escape' && e.code !== 'Space') return
    e.preventDefault()
    if (e.code === 'Escape') return stop()
    if (e.repeat) return
    if (running || homing) pause()
    else if (paused) resume()
  })
  // A focused button or checkbox would otherwise also "click" when Space is released
  document.addEventListener('keyup', (e) => e.code === 'Space' && e.preventDefault())
  // Safety: never keep moving when nobody can see the controls
  const leave = () => {
    clearTimeout(bpmTimer)
    if (running || homing) stop()
  }
  document.addEventListener('visibilitychange', () => document.hidden && leave())
  window.addEventListener('pagehide', leave)

  paint()
  connect()
})()
