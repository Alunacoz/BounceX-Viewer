/**
 * BounceX Viewer — Player settings menu (the gear icon)
 *
 * A YouTube-style pop-up panel for the options that would otherwise crowd the
 * control bar: loop, autoplay, flip Y, keep-screen-on, and the OSSM controls.
 *
 * Load after player-core.js and BEFORE ossm.js / player.js / playlist.js.
 * The gear button + panel are created automatically when the player engine is
 * created; pages and ossm.js then add their rows:
 *
 *   PlayerMenu.addToggle({ section, label, get, set })
 *   PlayerMenu.addCustom(section, element)
 *   PlayerMenu.onRefresh(fn)     // called whenever the panel is repainted
 *   PlayerMenu.refresh()
 */
;(function () {
  'use strict'

  const GEAR_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="12" cy="12" r="3"/>' +
    '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>'

  const SECTION_ORDER = ['Playback', 'Display', 'OSSM']

  let gear = null
  let panel = null
  const sections = new Map() // name -> body element
  const painters = [] // toggle repaint fns
  const refreshHooks = []
  const pending = [] // rows added before the panel exists

  const isOpen = () => !!panel && panel.classList.contains('open')

  function getSection(name) {
    if (sections.has(name)) return sections.get(name)
    const wrap = document.createElement('div')
    wrap.className = 'pm-section'
    wrap.dataset.section = name
    wrap.innerHTML = `<div class="pm-title">${name}</div><div class="pm-body"></div>`
    // keep sections in a fixed order regardless of when they were added
    const rank = (n) => {
      const i = SECTION_ORDER.indexOf(n)
      return i === -1 ? SECTION_ORDER.length : i
    }
    const after = [...panel.children].find(
      (c) => rank(c.dataset.section) > rank(name),
    )
    panel.insertBefore(wrap, after || null)
    const body = wrap.querySelector('.pm-body')
    sections.set(name, body)
    return body
  }

  function refresh() {
    painters.forEach((p) => p())
    sections.forEach((body) => {
      body.parentNode.hidden = [...body.children].every((c) => c.hidden)
    })
    refreshHooks.forEach((h) => {
      try {
        h()
      } catch {}
    })
  }

  /** Size the panel so it never pokes out of the (overflow-hidden) player box. */
  function fit() {
    const container = document.getElementById('playerContainer')
    const controls = panel.parentNode
    if (!container || !controls) return
    const avail = container.clientHeight - controls.offsetHeight - 14
    panel.style.maxHeight = Math.max(150, avail) + 'px'
  }

  function open() {
    if (!panel) return
    panel.hidden = false
    panel.classList.add('open')
    gear.classList.add('active')
    gear.setAttribute('aria-expanded', 'true')
    refresh()
    fit()
  }

  function close() {
    if (!panel) return
    panel.classList.remove('open')
    panel.hidden = true
    gear.classList.remove('active')
    gear.setAttribute('aria-expanded', 'false')
  }

  function addToggle(opts) {
    if (!panel) {
      pending.push(() => addToggle(opts))
      return
    }
    const row = document.createElement('div')
    row.className = 'pm-row pm-toggle'
    row.setAttribute('role', 'switch')
    row.tabIndex = 0
    row.innerHTML =
      '<span class="pm-label"></span><span class="pm-switch"><i></i></span>'
    row.querySelector('.pm-label').textContent = opts.label
    const paint = () => {
      const on = !!opts.get()
      row.classList.toggle('on', on)
      row.hidden = opts.visible ? !opts.visible() : false
      row.setAttribute('aria-checked', String(on))
    }
    const flip = () => {
      opts.set(!opts.get())
      refresh()
    }
    row.addEventListener('click', flip)
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        flip()
      }
    })
    // rows sort by `order` (default 50) within their section
    row.dataset.order = String(opts.order ?? 50)
    const body = getSection(opts.section || 'Playback')
    const next = [...body.children].find(
      (c) => Number(c.dataset.order ?? 50) > Number(row.dataset.order),
    )
    body.insertBefore(row, next || null)
    painters.push(paint)
    paint()
  }

  function addCustom(section, element) {
    if (!panel) {
      pending.push(() => addCustom(section, element))
      return
    }
    getSection(section).appendChild(element)
  }

  function mount() {
    if (panel) return
    const controls = document.querySelector('.player-controls')
    const anchor = document.getElementById('btnTheater')
    if (!controls || !anchor) return

    gear = document.createElement('button')
    gear.className = 'ctrl-btn'
    gear.id = 'btnSettings'
    gear.type = 'button'
    gear.title = 'Settings'
    gear.setAttribute('aria-haspopup', 'true')
    gear.setAttribute('aria-expanded', 'false')
    gear.innerHTML = GEAR_SVG
    anchor.parentNode.insertBefore(gear, anchor)

    panel = document.createElement('div')
    panel.className = 'player-menu'
    panel.id = 'playerMenu'
    panel.hidden = true
    controls.appendChild(panel)

    gear.addEventListener('click', (e) => {
      e.stopPropagation()
      isOpen() ? close() : open()
    })
    document.addEventListener('click', (e) => {
      if (isOpen() && !panel.contains(e.target) && !gear.contains(e.target))
        close()
    })
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && isOpen()) {
          close()
          e.stopPropagation()
        }
      },
      true,
    )
    window.addEventListener('resize', () => {
      if (isOpen()) fit()
    })
    document.addEventListener('fullscreenchange', () => {
      if (isOpen()) fit()
    })

    // Flip Y: reuse the engine's own button (now hidden) so its logic stays in
    // one place; the menu row just clicks it and mirrors its state.
    const flip = document.getElementById('flipYBtn')
    if (flip) {
      flip.style.display = 'none'
      addToggle({
        section: 'Display',
        order: 10,
        label: 'Flip Y axis',
        // DH mode draws circles, not a waveform, so flipping is meaningless
        visible: () => !(typeof getSettings === 'function' && getSettings().dhMode === true),
        get: () => flip.classList.contains('active'),
        set: () => flip.click(),
      })
    }

    // Keep the screen on while playing (only offered where the browser can)
    if ('wakeLock' in navigator && typeof getSettings === 'function') {
      addToggle({
        section: 'Playback',
        order: 90,
        label: 'Keep screen on',
        get: () => getSettings().keepAwake !== false,
        set: (on) => {
          setSettings({ keepAwake: on })
          const eng = window.PlayerMenu && window.PlayerMenu.engine
          if (eng && eng.refreshWakeLock) eng.refreshWakeLock()
        },
      })
    }

    pending.splice(0).forEach((fn) => fn())
  }

  window.PlayerMenu = {
    engine: null,
    addToggle,
    addCustom,
    onRefresh: (fn) => refreshHooks.push(fn),
    refresh,
    open,
    close,
    isOpen,
  }

  // Create the gear + panel as soon as the engine (and so the controls) exist.
  if (typeof window.createPlayerEngine === 'function') {
    const orig = window.createPlayerEngine
    window.createPlayerEngine = function () {
      const engine = orig.apply(this, arguments)
      window.PlayerMenu.engine = engine
      mount()
      return engine
    }
  }
})()
