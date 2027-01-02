/**
 * Sync calibration: a metronome plus a matching OSSM stroke, sent with the
 * same MOVE / PLAY commands as video playback, so the offset found here applies.
 */
;(function () {
  'use strict'
  const $ = (id) => document.getElementById(id)
  const CMD = { MOVE: 1, PLAY: 5, PAUSE: 6, RESET: 7, HOMING: 8, SPEED: 10, ACCEL: 11, RANGE: 12, HOME_SPEED: 13 }
  let ws = null, deviceUp = false
  let running = false, synced = false, homing = null, gen = 0
  let t0 = 0, beat = 1000, next = 0, nextClick = 0, audio = null, resync = null, note = ''

  const ready = () => ws && ws.readyState === 1 && deviceUp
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
  const pos = (d) => Math.round((BxOssm.getConfig().invert ? 1 - d : d) * 10000)

  // Path: bottom at even half-beats, top (the click) at odd ones
  const half = () => beat / 2
  const move = (i) => send(CMD.MOVE, [4, Math.round(i * half())], [2, pos(i % 2)], [1, 1], [1, 2], [1, 0])
  // Ten beats of lead keeps path time positive for any offset
  const pathMs = () => performance.now() - t0 + 10 * beat + BxOssm.getConfig().offsetMs

  /** Queue moves from the current time and start the device clock there. */
  function play() {
    const c = Math.floor(pathMs() / half())
    send(CMD.PAUSE)
    send(CMD.RESET)
    for (next = c; next <= c + 6; next++) move(next)
    send(CMD.PLAY, [1, 2], [4, Math.round(pathMs())])
    synced = true
  }

  async function startDevice() {
    if (!ready() || !running) return
    const g = ++gen
    const c = BxOssm.getConfig()
    synced = false
    send(CMD.SPEED, [4, Math.min(c.maxSpeed, 200000)])
    send(CMD.ACCEL, [4, Math.min(c.maxAccel, 2147483647)])
    send(CMD.RANGE, [1, 0], [2, c.rangeMin * 100])
    send(CMD.RANGE, [1, 1], [2, c.rangeMax * 100])
    send(CMD.HOME_SPEED, [4, c.homingSpeed])
    send(CMD.PAUSE)
    send(CMD.RESET)
    const done = new Promise((r) => (homing = r))
    send(CMD.HOMING, [4, pos(0)])
    await done
    if (g !== gen || !running) return
    play()
    paint()
  }

  function start() {
    beat = 60000 / Number($('bpm').value)
    audio = audio || new AudioContext()
    audio.resume()
    running = true
    note = ''
    t0 = performance.now()
    nextClick = 0
    $('toggle').textContent = 'Stop'
    startDevice()
    paint()
  }
  function stop(why = '', quiet = false) {
    gen++
    running = synced = false
    clearTimeout(resync)
    if (!quiet) send(CMD.PAUSE)
    note = why
    $('toggle').textContent = 'Start metronome'
    paint()
  }

  /** Schedule a click so it is HEARD at performance time `at`. */
  function click(at) {
    const ts = audio.getOutputTimestamp()
    const when = ts.performanceTime
      ? ts.contextTime + (at - ts.performanceTime) / 1000
      : audio.currentTime + (at - performance.now()) / 1000
    const o = audio.createOscillator(), g = audio.createGain()
    o.frequency.value = 1200
    g.gain.setValueAtTime(0.5, Math.max(0, when))
    g.gain.exponentialRampToValueAtTime(0.001, Math.max(0, when) + 0.05)
    o.connect(g).connect(audio.destination)
    o.start(Math.max(0, when))
    o.stop(Math.max(0, when) + 0.06)
  }

  setInterval(() => {
    if (!running) return
    // Clicks fall at half a beat, then every beat
    while (t0 + half() + nextClick * beat < performance.now() + 300) click(t0 + half() + nextClick++ * beat)
    if (!synced) return
    const c = Math.floor(pathMs() / half())
    while (next <= c + 6) move(next++)
  }, 25)

  function draw() {
    const x = $('beat').getContext('2d')
    const t = running ? performance.now() - t0 : 0
    const Y = (ms) => 200 - ((1 - Math.cos((ms / beat) * 2 * Math.PI)) / 2) * 180
    x.clearRect(0, 0, 480, 220)
    const hit = running && Math.abs((t % beat) - half()) < 60
    x.fillStyle = hit ? '#3dd6c8' : '#353a52'
    x.fillRect(0, 18, 480, hit ? 5 : 2)
    x.strokeStyle = '#f0b429'
    x.lineWidth = 3
    x.beginPath()
    for (let px = 0; px <= 480; px += 4) x.lineTo(px, Y(t + (px - 240) * 6))
    x.stroke()
    x.fillStyle = '#fff'
    x.beginPath()
    x.arc(240, Y(t), 10, 0, 7)
    x.fill()
    requestAnimationFrame(draw)
  }

  function paint() {
    // Don't overwrite a number while it is being typed
    if (document.activeElement !== $('off')) $('off').value = BxOssm.getConfig().offsetMs
    $('status').textContent = note || (!deviceUp ? 'No OSSM found (metronome still works).' : synced ? 'OSSM running' : running ? 'Moving to start…' : 'OSSM ready')
  }

  async function connect() {
    const c = await window._bxConfigP
    ws = new WebSocket(`ws://${location.hostname}:${(c && c.ossmPort) || 8008}/browser`)
    ws.binaryType = 'arraybuffer'
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') {
        const m = JSON.parse(e.data)
        if (m.type === 'preempted') return stop('Another tab took control', true)
        if (m.type === 'status') {
          const was = deviceUp
          deviceUp = !!m.device
          if (!deviceUp) synced = false
          else if (!was) startDevice()
        }
      } else {
        const b = new Uint8Array(e.data)
        if (b[0] === 0 && b[1] === CMD.HOMING && homing) homing()
      }
      paint()
    }
    ws.onclose = () => {
      deviceUp = synced = false
      paint()
      setTimeout(connect, 2000)
    }
  }

  $('toggle').onclick = () => (running ? stop() : start())
  $('bpm').onchange = () => {
    if (!running) return
    stop()
    start()
  }
  function setOffset(v) {
    BxOssm.setConfig({ offsetMs: Math.max(-5000, Math.min(5000, Math.round(v))) })
    $('off').value = BxOssm.getConfig().offsetMs
    // Wait for the presses to settle before restarting the device clock
    clearTimeout(resync)
    resync = setTimeout(() => running && synced && play(), 250)
  }
  document.querySelectorAll('[data-step]').forEach((b) => {
    b.onclick = () => setOffset(BxOssm.getConfig().offsetMs + Number(b.dataset.step))
  })
  // Typed values apply on Enter or when the box loses focus
  $('off').onchange = () => {
    const v = parseFloat($('off').value)
    setOffset(Number.isNaN(v) ? BxOssm.getConfig().offsetMs : v)
  }
  document.addEventListener('keydown', (e) => e.code === 'Escape' && running && stop())
  document.addEventListener('visibilitychange', () => document.hidden && running && stop())
  window.addEventListener('pagehide', () => running && stop())

  paint()
  draw()
  connect()
})()
