/**
 * BounceX Viewer — Playlist Player
 *
 * Handles playlist mode (playlist.html?p=...).
 * All shared rendering/controls logic lives in player-core.js.
 * This file is responsible for:
 *   - Loading the playlist JSON and all video metas
 *   - Building the playlist page HTML (player + track sidebar)
 *   - Track navigation (prev/next, click-to-jump, auto-advance)
 *   - Updating the info panel on track change
 */

const PLAYLIST_BASE = 'playlists'

/** Compute peak marker frames — markers where depth > both neighbours. */
function findPeaks(sortedMarkers) {
  const peaks = []
  for (let i = 1; i < sortedMarkers.length - 1; i++) {
    if (
      sortedMarkers[i].depth > sortedMarkers[i - 1].depth &&
      sortedMarkers[i].depth > sortedMarkers[i + 1].depth
    ) {
      peaks.push(sortedMarkers[i].frame)
    }
  }
  return peaks
}

let plDurMap = {}

/** Length in seconds of a track, or null if not known yet. */
function trackDurationSecs(m) {
  if (m.durationSecs > 0) return m.durationSecs
  if (m.duration > 0) return m.duration / 60
  const c = plDurMap[m._folder]
  return c && c.secs > 0 ? c.secs : null
}

const playlistParams = new URLSearchParams(window.location.search)
const playlistId = playlistParams.get('p')

if (!playlistId) {
  document.getElementById('playerLayout').innerHTML =
    '<div class="error-msg">No playlist specified. <a href="index.html" style="color:var(--accent)">Browse</a></div>'
} else {
  loadPlaylist(playlistId)
}

// ── Load & Initialise ─────────────────────────────────────────────────────────

async function loadPlaylist(id) {
  const layout = document.getElementById('playerLayout')
  try {
    const playlist = await fetchJSON(
      `${PLAYLIST_BASE}/${encodeURIComponent(id)}/meta.json`,
    )
    const videos = playlist.videos || []

    if (videos.length === 0) {
      layout.innerHTML =
        '<div class="error-msg">This playlist has no videos.</div>'
      return
    }

    // One broken/missing video must not take the whole playlist down:
    //   - meta.json absent (404) -> synthesise defaults (same as the browse page)
    //   - anything else fails   -> keep a greyed-out placeholder entry
    const metas = await Promise.all(
      videos.map(async (entry) => {
        const folder =
          typeof entry === 'string' ? entry : entry.id || entry.videoId
        const bxOverride =
          typeof entry === 'string' ? null : entry.bxFile || null
        let m
        try {
          m = await fetchJSON(
            `${VIDEO_BASE}/${encodeURIComponent(folder)}/meta.json`,
          )
        } catch (e) {
          if (/HTTP 404/.test(e.message)) m = { title: folder }
          else
            return {
              title: `${folder} (unavailable)`,
              _folder: folder,
              _bxFile: bxOverride,
              _missing: true,
            }
        }
        if (!m.videoFile) m.videoFile = `${folder}.mp4`
        if (!m.bxFiles && m.bxFile)
          m.bxFiles = [{ label: 'Default', file: m.bxFile }]
        if (!m.bxFiles || !m.bxFiles.length)
          m.bxFiles = [{ label: 'Default', file: `${folder}.bx` }]
        return { ...m, _folder: folder, _bxFile: bxOverride }
      }),
    )

    // videos/durations.json (written by the manager) fills in lengths that
    // meta.json does not carry, so the track list never shows a dash.
    try {
      plDurMap = await fetchJSON(`${VIDEO_BASE}/durations.json`)
    } catch {
      plDurMap = {}
    }

    document.title = `${playlist.title || id} — BounceX Viewer`

    layout.innerHTML = buildPlaylistHTML(playlist, metas)
    setupPlaylistPlayer(playlist, metas)
  } catch (e) {
    layout.innerHTML = `<div class="error-msg">Failed to load playlist.<br><small>${escHtml(e.message)}</small></div>`
    console.error(e)
  }
}

// ── HTML Builder ─────────────────────────────────────────────────────────────

// Render video description (handles both string and array formats)
function renderVideoDescription(meta) {
  if (!meta.description) return ''
  return Array.isArray(meta.description)
    ? meta.description
        .map((p) => `<p class="video-description">${renderDescription(p)}</p>`)
        .join('')
    : `<p class="video-description">${renderDescription(meta.description)}</p>`
}

// Update video description DOM element
function updateVideoDescription(meta) {
  const container = document.getElementById('videoDescContainer')
  if (!container) return
  container.innerHTML = renderVideoDescription(meta)
}

function buildPlaylistHTML(playlist, metas) {
  const trackerItems = metas
    .map((m, i) => {
      const folder = m._folder
      const thumbSrc = m.thumbnail
        ? `${VIDEO_BASE}/${encodeURIComponent(folder)}/${encodeURIComponent(m.thumbnail)}`
        : null
      const secs = m._missing ? null : trackDurationSecs(m)
      const timecode = secs ? framesToTimecode(Math.round(secs * 60)) : '—'
      return `
      <div class="playlist-track-item${m._missing ? ' track-missing' : ''}" id="ptrack-${i}" data-index="${i}"${m._missing ? ' style="opacity:0.45"' : ''}>
        <div class="ptrack-num">${i + 1}</div>
        <div class="ptrack-thumb">
          ${
            thumbSrc
              ? `<img src="${thumbSrc}" alt="" loading="lazy" onerror="this.style.display='none'">`
              : `<div class="ptrack-thumb-placeholder"></div>`
          }
        </div>
        <div class="ptrack-info">
          <div class="ptrack-title">${escHtml(m.title || folder)}</div>
          <div class="ptrack-author">${escHtml(m.pathCreator || 'Unknown')}</div>
        </div>
        <div class="ptrack-duration">${timecode}</div>
      </div>`
    })
    .join('')

  return `
  <div class="player-main">
    <a href="index.html" class="back-btn">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2">
        <polyline points="10,3 5,8 10,13"/>
      </svg>
      Back to browse
    </a>

    <div class="player-container" id="playerContainer">
      ${buildVideoWrapHTML({ hasLoadingOverlays: false })}
      ${buildControlsHTML({ hasPrevNext: true, hasFlipY: true, totalCount: metas.length })}
    </div>

    <div class="video-info">
      <h1 class="video-title" id="plCurrentTitle">${escHtml(metas[0].title || metas[0]._folder)}</h1>
      <div class="video-creator-row" id="plCurrentAuthors">
        <div class="video-creator"><span class="video-creator-label">Video Creator</span>${escHtml(metas[0].videoCreator || 'Unknown')}</div>
        <div class="video-creator"><span class="video-creator-label">Path Creator</span>${escHtml(metas[0].pathCreator || 'Unknown')}</div>
      </div>
      <div class="video-stats-row">
        <div class="stat-item"><span class="stat-label">Playlist</span><span class="stat-value">${escHtml(playlist.title || playlistId)}</span></div>
        <div class="stat-item"><span class="stat-label">Videos</span><span class="stat-value">${metas.length}</span></div>
        <div class="stat-item"><span class="stat-label">Track</span><span class="stat-value" id="plTrackNum">1 / ${metas.length}</span></div>
      </div>
      <div id="plWarning" class="error-msg" style="display:none;padding:0.6rem 0;text-align:left"></div>
      <div id="videoDescContainer">
        ${
          metas[0].description
            ? Array.isArray(metas[0].description)
              ? metas[0].description
                  .map(
                    (p) =>
                      `<p class="video-description">${renderDescription(p)}</p>`,
                  )
                  .join('')
              : `<p class="video-description">${renderDescription(metas[0].description)}</p>`
            : ''
        }
      </div>
      ${playlist.description ? `<p class="video-description" style="margin-top:1rem"><strong>Playlist Description:</strong> ${escHtml(playlist.description)}</p>` : ''}
    </div>
  </div>

  <aside class="player-sidebar">
    <div class="sidebar-section">
      <div class="sidebar-title pl-title-row">
        <span>${escHtml(playlist.title || 'Playlist')} — ${metas.length} videos</span>
        <span class="pl-modes">
          <button type="button" class="pl-mode-btn" id="plShuffleBtn" title="Shuffle" aria-label="Shuffle">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>
          </button>
          <button type="button" class="pl-mode-btn" id="plRepeatBtn" title="Loop playlist" aria-label="Loop playlist">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>
          </button>
        </span>
      </div>
      <div class="playlist-track-list" id="playlistTrackList">
        ${trackerItems}
      </div>
    </div>
  </aside>`
}

// ── Player Setup ─────────────────────────────────────────────────────────────

/** fetch text with a timeout so a stalled request can never hang a track load. */
async function fetchTextTimeout(url, ms) {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), ms)
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`)
    return await res.text()
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Timed out loading ${url}`)
    throw e
  } finally {
    clearTimeout(t)
  }
}

function parseBx(raw) {
  const parsed = JSON.parse(raw)
  const isBx2 = parsed.version === 2 || parsed.meta?.version === 2
  const markerData = isBx2 ? parsed.markers : parsed
  const effects = isBx2 && Array.isArray(parsed.effects) ? parsed.effects : []
  const peaks = findPeaks(
    Object.entries(markerData)
      .map(([k, v]) => ({ frame: parseInt(k), depth: parseFloat(v[0]) || 0 }))
      .sort((a, b) => a.frame - b.frame),
  )
  return { markerData, effects, peaks }
}

function setupPlaylistPlayer(playlist, metas) {
  const video = gaplessVideo(document.getElementById('mainVideo'))
  const canvas = document.getElementById('bxCanvas')
  const bxWrap = document.getElementById('bxWrap')

  // Playlist-only DOM refs
  const trackDisplay = document.getElementById('trackDisplay')
  const trackList = document.getElementById('playlistTrackList')
  const btnPrevTrack = document.getElementById('btnPrevTrack')
  const btnNextTrack = document.getElementById('btnNextTrack')
  const warnEl = document.getElementById('plWarning')

  const userSettings = typeof getSettings === 'function' ? getSettings() : {}

  let currentIndex = 0
  // Bumped on every track change. Every await in loadTrack re-checks it so a
  // slow, stale load can never overwrite a newer track (rapid next/next/next).
  let loadToken = 0
  // Per-track state shared by the initial load, the metadata handler and the
  // bx-file dropdown.
  let track = null

  const showWarn = (msg) => {
    warnEl.textContent = msg
    warnEl.style.display = ''
  }
  const hideWarn = () => {
    warnEl.style.display = 'none'
    warnEl.textContent = ''
  }

  // ── Create shared engine ────────────────────────────────────────────────────
  // Loop the current track (mobile has no right-click "loop")
  let loopOn = false
  try {
    loopOn = sessionStorage.getItem('bx_loop') === '1'
  } catch {}

  const engine = createPlayerEngine({
    video,
    canvas,
    bxWrap,
    userSettings,
    onEnded() {
      if (loopOn) {
        video.currentTime = 0
        video.play().catch(() => {})
        return
      }
      goTrack(1) // auto-advance
    },
  })

  // Loop the current video lives in the gear menu (repeat the whole playlist
  // is the button next to the playlist title).
  if (window.PlayerMenu) {
    window.PlayerMenu.addToggle({
      section: 'Playback',
      order: 10,
      label: 'Loop video',
      get: () => loopOn,
      set: (on) => {
        loopOn = on
        try {
          sessionStorage.setItem('bx_loop', on ? '1' : '0')
        } catch {}
      },
    })
  }

  video.addEventListener('error', () => {
    if (video.getAttribute('src')) showWarn('This video file could not be loaded.')
  })

  // ── Navigation ──────────────────────────────────────────────────────────────
  /** Nearest playable (non-placeholder) index from `from` going in `dir`, or -1. */
  function findPlayable(from, dir) {
    for (let i = from; i >= 0 && i < metas.length; i += dir)
      if (!metas[i]._missing) return i
    return -1
  }

  // ── Shuffle / loop playlist (remembered per tab) ────────────────────────────
  const readFlag = (k) => {
    try {
      return sessionStorage.getItem(k) === '1'
    } catch {
      return false
    }
  }
  const saveFlag = (k, v) => {
    try {
      sessionStorage.setItem(k, v ? '1' : '0')
    } catch {}
  }
  let shuffleOn = readFlag('bx_pl_shuffle')
  let repeatOn = readFlag('bx_pl_repeat')
  let order = metas.map((_, i) => i) // play order (indexes into metas)
  let pos = 0 // where the current track sits in `order`
  let nextLap = null // next shuffled lap, decided early so it can be buffered

  function shuffled(list) {
    const a = [...list]
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[a[i], a[j]] = [a[j], a[i]]
    }
    return a
  }

  /** (Re)build the play order around the track that should come first/now. */
  function buildOrder(current) {
    nextLap = null
    const all = metas.map((_, i) => i)
    if (!shuffleOn) {
      order = all
      pos = Math.max(0, current)
      return
    }
    order = [current, ...shuffled(all.filter((i) => i !== current))]
    pos = 0
  }

  /** Where prev (-1) / next (1) would go, without going there. */
  function findTrack(dir) {
    const n = order.length
    let list = order
    let p = pos
    for (let tries = 0; tries < n; tries++) {
      p += dir
      if (p >= n || p < 0) {
        if (!repeatOn) return null // end (or start) of the playlist
        if (shuffleOn && p >= n) {
          if (!nextLap) {
            // a new shuffled lap; don't open it with the track that just played
            nextLap = shuffled(metas.map((_, i) => i))
            if (n > 1 && nextLap[0] === currentIndex)
              [nextLap[0], nextLap[1]] = [nextLap[1], nextLap[0]]
          }
          list = nextLap
        }
        p = p >= n ? 0 : n - 1
      }
      const index = list[p]
      if (!metas[index]._missing) return { list, p, index }
    }
    return null
  }

  function goTrack(dir) {
    const t = findTrack(dir)
    if (!t) return
    if (t.list === nextLap) nextLap = null
    order = t.list
    pos = t.p
    loadTrack(t.index)
  }

  const shuffleBtn = document.getElementById('plShuffleBtn')
  const repeatBtn = document.getElementById('plRepeatBtn')
  function paintModes() {
    shuffleBtn.classList.toggle('active', shuffleOn)
    repeatBtn.classList.toggle('active', repeatOn)
    shuffleBtn.title = shuffleOn ? 'Shuffle: on' : 'Shuffle: off'
    repeatBtn.title = repeatOn ? 'Loop playlist: on' : 'Loop playlist: off'
  }
  shuffleBtn.addEventListener('click', () => {
    shuffleOn = !shuffleOn
    saveFlag('bx_pl_shuffle', shuffleOn)
    buildOrder(currentIndex)
    paintModes()
  })
  repeatBtn.addEventListener('click', () => {
    repeatOn = !repeatOn
    saveFlag('bx_pl_repeat', repeatOn)
    paintModes()
  })
  paintModes()

  function updateInfoPanel(meta, index) {
    const folder = meta._folder
    document.getElementById('plCurrentTitle').textContent = meta.title || folder
    const authorsEl = document.getElementById('plCurrentAuthors')
    if (authorsEl) {
      authorsEl.innerHTML = `
        <div class="video-creator"><span class="video-creator-label">Video Creator</span>${escHtml(meta.videoCreator || 'Unknown')}</div>
        <div class="video-creator"><span class="video-creator-label">Path Creator</span>${escHtml(meta.pathCreator || 'Unknown')}</div>`
    }
    document.getElementById('plTrackNum').textContent =
      `${index + 1} / ${metas.length}`
    updateVideoDescription(meta)
    if (trackDisplay)
      trackDisplay.textContent = `${index + 1} / ${metas.length}`

    trackList.querySelectorAll('.playlist-track-item').forEach((el, i) => {
      el.classList.toggle('active', i === index)
    })
    const activeEl = document.getElementById(`ptrack-${index}`)
    if (activeEl)
      activeEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }

  const blankPath = (frames) => new Float32Array(frames).fill(-1)
  const trackUrl = (folder, file) =>
    `${VIDEO_BASE}/${encodeURIComponent(folder)}/${encodeURIComponent(file)}`

  /** Fetch + parse a .bx file (one retry for transient failures). */
  async function fetchBx(folder, file) {
    let lastErr
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return parseBx(await fetchTextTimeout(trackUrl(folder, file), 20000))
      } catch (e) {
        lastErr = e
      }
    }
    throw lastErr
  }

  /** Per-entry override → first bxFiles entry → <folder>.bx */
  const bxFileFor = (meta) =>
    meta._bxFile ||
    (meta.bxFiles && meta.bxFiles[0] ? meta.bxFiles[0].file : null) ||
    `${meta._folder}.bx`
  const videoUrlFor = (meta) =>
    trackUrl(meta._folder, meta.videoFile || `${meta._folder}.mp4`)

  /** A track's path plus the fonts its text effects need. */
  async function loadBx(folder, file) {
    const bx = await fetchBx(folder, file)
    await loadEffectFonts(bx.effects, folder)
    return bx
  }

  // ── Gapless: buffer the next track's video and path before it is needed ────
  let nextBx = null // { url, promise }

  function preloadNext() {
    if (loopOn) return window.BxOssm && BxOssm.queueNext(null)
    if (!video.nearEnd()) return
    const t = findTrack(1)
    if (!t) return window.BxOssm && BxOssm.queueNext(null)
    const meta = metas[t.index]
    const url = videoUrlFor(meta)
    if (video.prepare(url)) {
      const entry = { url, bx: null, promise: loadBx(meta._folder, bxFileFor(meta)) }
      // A failure is retried when the track is loaded
      entry.promise.then((bx) => (entry.bx = bx)).catch(() => {})
      nextBx = entry
    }
    if (window.BxOssm && nextBx && nextBx.url === url && nextBx.bx)
      BxOssm.queueNext({
        data: nextBx.bx.markerData,
        peaks: nextBx.bx.peaks,
        offsetSecs: typeof meta.offset === 'number' ? meta.offset / 1000 : 0,
        key: meta._folder,
      })
  }
  video.addEventListener('timeupdate', preloadNext)
  video.addEventListener('progress', preloadNext)

  function applyBxToEngine(bx) {
    track.markerData = bx.markerData
    track.effects = bx.effects
    track.peaks = bx.peaks
    engine.loadBxData(
      buildPath(bx.markerData, track.frames),
      track.frames,
      bx.effects,
      bx.peaks,
    )
  }

  // ── Track loading ───────────────────────────────────────────────────────────
  async function loadTrack(index) {
    const token = ++loadToken
    currentIndex = index
    const k = order.indexOf(index)
    if (k >= 0) pos = k // clicking a track in the list moves the play position
    const meta = metas[index]
    const folder = meta._folder
    if (window.BxOssm) BxOssm.handoff() // before setVideoKey changes the offset
    if (window.BxOssm) BxOssm.setVideoKey(folder)

    updateInfoPanel(meta, index)
    hideWarn()

    const url = videoUrlFor(meta)
    const buffered = !meta._missing && video.has(url)
    const early = buffered && nextBx && nextBx.url === url ? nextBx.promise : null
    nextBx = null

    // Stop the old stream FIRST. A playing <video> holds a long-lived range
    // request open; dropping it immediately frees the connection for the
    // fetches below. (A buffered track is swapped in further down instead.)
    video.pause()
    if (!buffered) {
      video.drop()
      video.removeAttribute('src')
      video.load()
    }

    const initialFrames =
      meta.durationSecs != null
        ? Math.round(meta.durationSecs * 60)
        : meta.duration || 14400
    track = {
      folder,
      frames: initialFrames,
      markerData: null,
      effects: [],
      peaks: [],
    }

    // Clear the previous track's path so it never draws over the new video.
    engine.loadBxData(blankPath(initialFrames), initialFrames, [], [])
    // meta.offset is in milliseconds; the engine wants seconds (player.js does
    // the same conversion).
    engine.setOffset(typeof meta.offset === 'number' ? meta.offset / 1000 : 0)
    engine.resetSmoothTime()

    if (meta._missing) {
      showWarn('This video is unavailable (its meta.json could not be read).')
      return
    }

    const bxFileToLoad = bxFileFor(meta)

    renderBxSelect(meta, folder, bxFileToLoad, token)

    // Real duration from the video itself (as player.js does) — meta often
    // has no duration, and the 14400-frame fallback would freeze the ball
    // after 4 minutes.
    video.addEventListener(
      'loadedmetadata',
      () => {
        if (token !== loadToken) return
        if (!Number.isFinite(video.duration) || video.duration <= 0) return
        track.frames = Math.round(video.duration * FPS)
        // Fill in the sidebar length now that we know the real one
        const durEl = document.querySelector(`#ptrack-${index} .ptrack-duration`)
        if (durEl) durEl.textContent = framesToTimecode(track.frames)
        if (track.markerData) applyBxToEngine(track)
        else engine.loadBxData(blankPath(track.frames), track.frames, [], [])
      },
      { once: true },
    )

    // Start the video straight away; the path streams in alongside.
    if (buffered) video.swap()
    else {
      video.src = url
      video.load()
    }
    engine.resizeCanvas()
    video.play().catch(() => {})

    try {
      const load = () => loadBx(folder, bxFileToLoad)
      const bx = await (early ? early.catch(load) : load())
      if (token !== loadToken) return
      applyBxToEngine(bx)
    } catch (e) {
      if (token !== loadToken) return
      console.warn('Could not load bx file:', e)
      showWarn(`Could not load the path (.bx) for this track: ${e.message}`)
    }
  }

  /** Dropdown to switch between a track's .bx files (only if it has several). */
  function renderBxSelect(meta, folder, bxFileToLoad, token) {
    const bxSelectWrap = document.getElementById('bxSelectWrap')
    if (!bxSelectWrap) return
    const bxSources =
      meta.bxFiles && meta.bxFiles.length > 1 ? meta.bxFiles : null
    if (!bxSources) {
      bxSelectWrap.innerHTML = ''
      return
    }
    const selectedIdx = bxSources.findIndex((b) => b.file === bxFileToLoad)
    bxSelectWrap.innerHTML = `<select class="bx-select" id="bxSelect">
      ${bxSources.map((b, i) => `<option value="${i}"${i === selectedIdx ? ' selected' : ''}>${escHtml(b.label)}</option>`).join('')}
    </select>`
    document.getElementById('bxSelect').addEventListener('change', async (e) => {
      const b = bxSources[parseInt(e.target.value)]
      try {
        const bx = await fetchBx(folder, b.file)
        if (token !== loadToken) return
        await loadEffectFonts(bx.effects, folder)
        if (token !== loadToken) return
        hideWarn()
        applyBxToEngine(bx)
      } catch (err) {
        if (token !== loadToken) return
        console.warn('Could not load bx file:', err)
        showWarn(`Could not load ${b.file}: ${err.message}`)
      }
    })
  }

  // ── Playlist navigation controls ────────────────────────────────────────────
  if (btnPrevTrack) btnPrevTrack.addEventListener('click', () => goTrack(-1))
  if (btnNextTrack) btnNextTrack.addEventListener('click', () => goTrack(1))

  trackList.querySelectorAll('.playlist-track-item').forEach((item) => {
    item.addEventListener('click', () =>
      loadTrack(parseInt(item.dataset.index)),
    )
  })

  // ── Start first playable track ──────────────────────────────────────────────
  const playable = metas.map((_, i) => i).filter((i) => !metas[i]._missing)
  let first = playable.length ? playable[0] : 0
  if (shuffleOn && playable.length)
    first = playable[Math.floor(Math.random() * playable.length)]
  buildOrder(first)
  loadTrack(first)
}
