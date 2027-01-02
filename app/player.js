/**
 * BounceX Viewer — Single-Video Player
 *
 * Handles single-video watch mode (watch.html?v=...).
 * All shared rendering/controls logic lives in player-core.js.
 * This file is responsible for:
 *   - Loading video meta + bx files
 *   - Building the single-video page HTML
 *   - Wiring the bx-file dropdown and marker list (single-video only)
 *   - Wiring the video loading/buffering/seeking overlays (single-video only)
 *   - Autoplay / loop toggles, and switching videos IN PLACE (no page load, so
 *     the browser's "user has interacted" autoplay permission is kept)
 *   - Loading "more videos" sidebar suggestions (with a session watch history)
 */

// ── Shared state ──────────────────────────────────────────────────────────────

let playerApi = null // set by setupPlayer: { switchTo(data) }
let nextVideo = null // top unwatched suggestion {id, title}, set by loadMoreVideos
let durMap = {} // videos/durations.json (written by the manager)

// Videos already seen in this browser tab. "More Videos" / autoplay skip them
// so autoplay does not bounce back and forth between the same few videos.
const WATCHED_KEY = 'bx_watched'
function getWatched() {
  try {
    const a = JSON.parse(sessionStorage.getItem(WATCHED_KEY) || '[]')
    return Array.isArray(a) ? a : []
  } catch {
    return []
  }
}
function setWatched(list) {
  try {
    sessionStorage.setItem(WATCHED_KEY, JSON.stringify(list))
  } catch {}
}
function markWatched(id) {
  const list = getWatched()
  if (!list.includes(id)) {
    list.push(id)
    setWatched(list)
  }
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────

const params = new URLSearchParams(window.location.search)
const videoId = params.get('v')

// playlist.html also loads player-core.js but not this file, so no guard needed.
if (!videoId) {
  document.getElementById('playerLayout').innerHTML =
    '<div class="error-msg">No video specified. <a href="index.html" style="color:var(--accent)">Browse videos</a></div>'
} else {
  loadPlayer(videoId)
}

// Back/forward after in-place switches: just load whatever the URL says.
window.addEventListener('popstate', () => location.reload())

// ── Load & Initialise ────────────────────────────────────────────────────────

/** Fetch everything needed to play one video (meta, bx files, fonts, path). */
async function loadVideoData(id) {
  // meta.json is optional — fall back to folder-name defaults if absent
  let meta
  try {
    meta = await fetchJSON(`${VIDEO_BASE}/${encodeURIComponent(id)}/meta.json`)
  } catch (e) {
    if (/HTTP 404/.test(e.message)) {
      meta = { title: id, videoFile: `${id}.mp4`, bxFiles: [{ label: 'Default', file: `${id}.bx` }] }
    } else {
      throw e
    }
  }

  // Normalise missing videoFile — assume <folder>.mp4 by convention
  if (!meta.videoFile) meta.videoFile = `${id}.mp4`

  // Normalise legacy single-file field so all downstream code only sees bxFiles
  if (!meta.bxFiles && meta.bxFile) {
    meta.bxFiles = [{ label: 'Default', file: meta.bxFile }]
  }
  if (!meta.bxFiles || meta.bxFiles.length === 0) {
    throw new Error('No bx path file specified in meta.json')
  }

  const bxSources = await Promise.all(
    meta.bxFiles.map(async (b) => {
      const url = `${VIDEO_BASE}/${encodeURIComponent(id)}/${encodeURIComponent(b.file)}`
      const raw = await fetchText(url)
      try {
        const parsed = JSON.parse(raw)
        // Support plain .bx, version:2 at root, and new meta.version structure
        const isBx2 = parsed.version === 2 || parsed.meta?.version === 2
        const markerData = isBx2 ? parsed.markers : parsed
        const effects    = isBx2 && Array.isArray(parsed.effects) ? parsed.effects : []
        const markers = markersFromData(markerData)
        return { label: b.label || 'Default', file: b.file, data: markerData, effects, _peaks: findPeaks(markers) }
      } catch (e) {
        throw new Error(`Could not load bx file "${b.file}": ${e.message}`)
      }
    }),
  )

  // Load any custom fonts referenced by text effects
  const allEffects = bxSources.flatMap(s => s.effects || [])
  await loadEffectFonts(allEffects, id)

  // Derive initial frame count from bx data — real value set via loadedmetadata
  const markerData = bxSources[0].data
  const maxBxFrame =
    Object.keys(markerData).reduce((m, k) => Math.max(m, parseInt(k)), 0) + 1
  const initialFrames = Math.max(maxBxFrame, 1)

  return {
    meta,
    id,
    bxSources,
    markers: markersFromData(markerData),
    path: buildPath(markerData, initialFrames),
    totalFrames: initialFrames,
  }
}

async function loadPlayer(id) {
  const layout = document.getElementById('playerLayout')
  try {
    const data = await loadVideoData(id)
    try {
      durMap = await fetchJSON(`${VIDEO_BASE}/durations.json`)
    } catch {
      durMap = {}
    }

    document.title = `${data.meta.title || id} – BounceX Viewer`
    markWatched(id)
    if (window.BxOssm) BxOssm.setVideoKey(id)

    layout.innerHTML = buildPlayerHTML(data.meta, id, data.markers, data.bxSources)
    setupPlayer(data)
    loadMoreVideos(id, data.meta.tags || [])
  } catch (e) {
    layout.innerHTML = `<div class="error-msg">Failed to load video.<br><small>${escHtml(e.message)}</small></div>`
    console.error(e)
  }
}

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

/** Parse a raw markerData object into a sorted marker array. */
function markersFromData(markerData) {
  return Object.entries(markerData)
    .map(([k, v]) => ({
      frame: parseInt(k),
      depth: v[0],
      trans: v[1],
      ease: v[2],
      aux: v[3],
    }))
    .sort((a, b) => a.frame - b.frame)
}

// ── HTML Builder ─────────────────────────────────────────────────────────────

function buildMarkerRows(markers) {
  return markers
    .map(
      (m, i) => `
    <div class="marker-list-item" data-frame="${m.frame}" id="mli-${i}">
      <span class="marker-frame-num">${m.frame}</span>
      <div class="marker-depth-bar">
        <div class="marker-depth-fill" style="width:${(m.depth * 100).toFixed(1)}%"></div>
      </div>
      <span class="marker-depth-val">${m.depth.toFixed(2)}</span>
      <span class="marker-ease-tag">${easeLabel(m.trans, m.ease)}</span>
    </div>`,
    )
    .join('')
}

function buildBxSelectHTML(bxSources) {
  return bxSources.length > 1
    ? `<select class="bx-select" id="bxSelect">
        ${bxSources.map((b, i) => `<option value="${i}">${escHtml(b.label)}</option>`).join('')}
       </select>`
    : ''
}

/** Everything inside .video-info (title, creators, stats, description, tags). */
function buildInfoHTML(meta, id, markers) {
  const tags = meta.tags || []
  const highlights = (meta.highlightedTags || []).slice(0, 3)
  return `
      <div class="card-highlight-tags" style="margin-bottom:0.6rem">
        ${highlights.map((t) => `<span class="card-tag">${escHtml(t)}</span>`).join('')}
      </div>
      <h1 class="video-title">${escHtml(meta.title || id)}</h1>
      <div class="video-creator-row">
        <div class="video-creator"><span class="video-creator-label">Video Creator</span>${escHtml(meta.videoCreator || 'Unknown')}</div>
        <div class="video-creator"><span class="video-creator-label">Path Creator</span>${escHtml(meta.pathCreator || 'Unknown')}</div>
      </div>

      <div class="video-stats-row">
        <div class="stat-item"><span class="stat-label">BPM</span><span class="stat-value">${meta.bpm || '–'}</span></div>
        <div class="stat-item"><span class="stat-label">Duration</span><span class="stat-value" id="statDuration">–</span></div>
        <div class="stat-item"><span class="stat-label">Frames</span><span class="stat-value" id="statFrames">–</span></div>
        <div class="stat-item"><span class="stat-label">Markers</span><span class="stat-value" id="statsMarkerCount">${markers.length}</span></div>
      </div>

      ${
        meta.description
          ? Array.isArray(meta.description)
            ? meta.description
                .map(
                  (p) =>
                    `<p class="video-description">${renderDescription(p)}</p>`,
                )
                .join('')
            : `<p class="video-description">${renderDescription(meta.description)}</p>`
          : ''
      }

      <div class="video-tags-section">
        ${tags.map((t) => `<a href="index.html?q=${encodeURIComponent(t)}" class="video-tag">#${escHtml(t)}</a>`).join('')}
      </div>`
}

/** Everything inside the sidebar <aside> (tabs, BounceX data, more videos). */
function buildSidebarHTML(markers, bxSources) {
  return `
    <div class="sidebar-tabs">
      <button class="sidebar-tab" id="sidebarTabBx">BounceX Data</button>
      <button class="sidebar-tab active" id="sidebarTabMore">More Videos</button>
    </div>

    <div class="sidebar-panel" id="sidebarPanelBx">
      <div class="sidebar-section">
        <div class="sidebar-title">Stats</div>
        <div class="bx-stats-grid">
          <div class="bx-stat-box"><div class="bx-stat-label">Markers</div><div class="bx-stat-value" id="sidebarMarkerCount">${markers.length}</div></div>
          <div class="bx-stat-box"><div class="bx-stat-label">BX File</div><div class="bx-stat-value" id="sidebarBxFile" style="font-size:0.72rem">${escHtml(bxSources[0].file)}</div></div>
          <div class="bx-stat-box"><div class="bx-stat-label">Current Depth</div><div class="bx-stat-value" id="curDepth">–</div></div>
          <div class="bx-stat-box"><div class="bx-stat-label">Current Frame</div><div class="bx-stat-value" id="curFrame">0</div></div>
        </div>
      </div>

      <div class="sidebar-section">
        <div class="sidebar-title" id="markerListTitle">Markers (${markers.length})</div>
        <div class="marker-list" id="markerList">${buildMarkerRows(markers)}</div>
      </div>
    </div>

    <div class="sidebar-panel active" id="sidebarPanelMore">
      <div class="more-videos-list" id="moreVideosList">
        <div style="color:var(--text3);font-size:0.75rem;font-family:var(--mono);padding:0.5rem 0">Loading…</div>
      </div>
    </div>`
}

function buildPlayerHTML(meta, id, markers, bxSources) {
  const folder = id
  return `
  <div class="player-main">
    <a href="index.html" class="back-btn">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2">
        <polyline points="10,3 5,8 10,13"/>
      </svg>
      Back to browse
    </a>

    <div class="player-container" id="playerContainer">
      ${buildVideoWrapHTML({ videoSrc: `${VIDEO_BASE}/${encodeURIComponent(folder)}/${encodeURIComponent(meta.videoFile)}`, hasLoadingOverlays: true })}
      ${buildControlsHTML({ hasFlipY: true, bxSelectHtml: buildBxSelectHTML(bxSources), duration: '' })}
    </div>

    <div class="video-info" id="videoInfo">${buildInfoHTML(meta, id, markers)}</div>
  </div>

  <aside class="player-sidebar" id="playerSidebar">${buildSidebarHTML(markers, bxSources)}</aside>`
}

// ── Player Setup ─────────────────────────────────────────────────────────────

function setupPlayer(data) {
  // Current video — all re-assigned by switchTo() when autoplay moves on.
  let { meta, id, path, markers, totalFrames, bxSources } = data

  const video = gaplessVideo(document.getElementById('mainVideo'))
  const canvas = document.getElementById('bxCanvas')
  const bxWrap = document.getElementById('bxWrap')

  // Single-video–only DOM refs that never get replaced
  const videoLoadingOverlay = document.getElementById('videoLoadingOverlay')
  const videoLoadingProgressText = document.getElementById(
    'videoLoadingProgressText',
  )
  const videoLoadingProgressFill = document.getElementById(
    'videoLoadingProgressFill',
  )
  const videoBufferingOverlay = document.getElementById('videoBufferingOverlay')
  const videoSeekingOverlay = document.getElementById('videoSeekingOverlay')
  const videoSeekingOverlayText = document.getElementById(
    'videoSeekingOverlayText',
  )
  const videoSeekingOverlayHint = document.getElementById(
    'videoSeekingOverlayHint',
  )

  // DOM refs that live inside the info/sidebar/bx-select markup. switchTo()
  // replaces that markup, so these are re-queried by bindDynamicDom().
  let curDepthEl = document.getElementById('curDepth')
  let curFrameEl = document.getElementById('curFrame')
  let markerListEl = document.getElementById('markerList')
  // Declared up here (not next to its listener below) so onVideoMetadataLoaded
  // can safely read it even when the video's duration is already known.
  let bxSelect = document.getElementById('bxSelect')
  // Path time = video time - offset, so marker clicks must add the offset back.
  let markerOffsetSecs = typeof meta.offset === 'number' ? meta.offset / 1000 : 0

  const userSettings = typeof getSettings === 'function' ? getSettings() : {}
  let lastHighlightedMarker = -1
  let hasCanPlayed = false
  let seekingLongTimer = null

  // ── Seeking overlays ────────────────────────────────────────────────────────
  function onSeeking() {
    // "Buffering…" (a separate, semi-transparent overlay) used to show through
    // underneath "Seeking…" while seeking; only one may be visible at a time.
    if (videoBufferingOverlay)
      videoBufferingOverlay.setAttribute('aria-hidden', 'true')
    if (videoSeekingOverlay) videoSeekingOverlay.removeAttribute('aria-hidden')
    if (videoSeekingOverlayText)
      videoSeekingOverlayText.textContent = 'Seeking…'
    if (videoSeekingOverlayHint)
      videoSeekingOverlayHint.setAttribute('aria-hidden', 'true')
    clearTimeout(seekingLongTimer)
    seekingLongTimer = setTimeout(() => {
      seekingLongTimer = null
      if (videoSeekingOverlayText)
        videoSeekingOverlayText.textContent = 'Re-buffering…'
      if (videoSeekingOverlayHint)
        videoSeekingOverlayHint.removeAttribute('aria-hidden')
    }, 2500)
  }

  function onSeeked() {
    clearTimeout(seekingLongTimer)
    seekingLongTimer = null
    if (videoSeekingOverlay)
      videoSeekingOverlay.setAttribute('aria-hidden', 'true')
    if (videoSeekingOverlayHint)
      videoSeekingOverlayHint.setAttribute('aria-hidden', 'true')
  }

  function onCanPlay() {
    hasCanPlayed = true
    if (videoLoadingOverlay)
      videoLoadingOverlay.setAttribute('aria-hidden', 'true')
    if (videoBufferingOverlay)
      videoBufferingOverlay.setAttribute('aria-hidden', 'true')
  }

  function onWaiting() {
    if (!hasCanPlayed) return
    // A seek also fires 'waiting'; the Seeking overlay already covers that.
    if (videoSeekingOverlay && !videoSeekingOverlay.hasAttribute('aria-hidden'))
      return
    if (videoBufferingOverlay)
      videoBufferingOverlay.removeAttribute('aria-hidden')
  }

  function onPlaying() {
    if (videoBufferingOverlay)
      videoBufferingOverlay.setAttribute('aria-hidden', 'true')
  }

  function formatTime(secs) {
    return `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(Math.floor(secs % 60)).padStart(2, '0')}`
  }

  function onProgress() {
    if (
      !videoLoadingOverlay ||
      videoLoadingOverlay.getAttribute('aria-hidden') === 'true'
    )
      return
    const b = video.buffered
    const bufferedEnd = b.length ? b.end(b.length - 1) : 0
    const dur = video.duration
    if (Number.isFinite(dur) && dur > 0) {
      const pct = Math.min(100, (bufferedEnd / dur) * 100)
      if (videoLoadingProgressFill)
        videoLoadingProgressFill.style.width = `${pct}%`
      if (videoLoadingProgressText)
        videoLoadingProgressText.textContent =
          pct >= 100
            ? 'Almost ready…'
            : `Buffered ${formatTime(bufferedEnd)} / ${formatTime(dur)} (${Math.round(pct)}%)`
    } else {
      if (videoLoadingProgressText)
        videoLoadingProgressText.textContent =
          bufferedEnd > 0
            ? `Loading metadata… (${formatTime(bufferedEnd)} received)`
            : 'Loading metadata…'
      if (videoLoadingProgressFill) videoLoadingProgressFill.style.width = '0%'
    }
  }

  // If video is already ready (e.g. cached), hide loading overlay immediately
  if (video.readyState >= 3) {
    hasCanPlayed = true
    if (videoLoadingOverlay)
      videoLoadingOverlay.setAttribute('aria-hidden', 'true')
  } else {
    onProgress()
  }

  // ── Per-frame callback: update sidebar stats + marker highlight ─────────────
  let activeMarkers = markers
  function onFrame(curFrame, curDepth) {
    if (curFrameEl) curFrameEl.textContent = curFrame
    if (curDepthEl) curDepthEl.textContent = curDepth.toFixed(3)

    let nearestIdx = -1,
      nearestDist = Infinity
    activeMarkers.forEach((m, i) => {
      const dist = Math.abs(m.frame - curFrame)
      if (dist < nearestDist) {
        nearestDist = dist
        nearestIdx = i
      }
    })
    if (nearestIdx !== lastHighlightedMarker) {
      const prev = markerListEl.querySelector('.marker-list-item.current')
      if (prev) prev.classList.remove('current')
      const next = document.getElementById(`mli-${nearestIdx}`)
      if (next) next.classList.add('current')
      lastHighlightedMarker = nearestIdx
    }
  }

  // ── Autoplay + loop ─────────────────────────────────────────────────────────
  let loopOn = false
  try {
    loopOn = sessionStorage.getItem('bx_loop') === '1'
  } catch {}
  let acTimer = null
  let switching = false

  // "Up next" card shown during the countdown
  const wrapEl = document.getElementById('videoWrap')
  const acCard = document.createElement('div')
  acCard.className = 'autoplay-card'
  acCard.id = 'autoplayCard'
  acCard.hidden = true
  // Top to bottom: thumbnail, "Autoplaying … in N seconds…", buttons, ring.
  const RING_R = 20
  const RING_C = 2 * Math.PI * RING_R
  acCard.innerHTML =
    '<div class="autoplay-thumb" id="autoplayThumb"><img id="autoplayThumbImg" alt=""></div>' +
    '<div class="autoplay-text">Autoplaying <b id="autoplayTitle"></b> in ' +
    '<span id="autoplayCount">0</span> <span id="autoplayUnit">seconds</span>…</div>' +
    '<div class="autoplay-actions">' +
    '<button type="button" id="autoplayNow">Play now</button>' +
    '<button type="button" id="autoplayCancel">Cancel</button></div>' +
    '<svg class="autoplay-ring" viewBox="0 0 48 48" aria-hidden="true">' +
    '<circle class="ring-bg" cx="24" cy="24" r="' + RING_R + '"/>' +
    '<circle class="ring-fg" id="autoplayRing" cx="24" cy="24" r="' + RING_R + '"' +
    ' transform="rotate(-90 24 24)"/></svg>'
  if (wrapEl) wrapEl.appendChild(acCard)
  const acCount = acCard.querySelector('#autoplayCount')
  const acUnit = acCard.querySelector('#autoplayUnit')
  const acTitle = acCard.querySelector('#autoplayTitle')
  const acThumb = acCard.querySelector('#autoplayThumb')
  const acThumbImg = acCard.querySelector('#autoplayThumbImg')
  const acRing = acCard.querySelector('#autoplayRing')

  /** Loop + Autoplay live in the player's gear menu. */
  function registerMenuToggles() {
    if (!window.PlayerMenu) return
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
        if (on) cancelCountdown()
      },
    })
    window.PlayerMenu.addToggle({
      section: 'Playback',
      order: 20,
      label: 'Autoplay next video',
      get: () => typeof getSettings === 'function' && getSettings().autoplay === true,
      set: (on) => {
        setSettings({ autoplay: on })
        if (!on) cancelCountdown()
      },
    })
  }

  function cancelCountdown() {
    clearInterval(acTimer)
    acTimer = null
    acCard.hidden = true
    // reset the ring so the next countdown starts closed again
    acRing.style.transition = 'none'
    acRing.style.strokeDashoffset = '0'
  }

  function startCountdown(secs, next) {
    cancelCountdown()
    acTitle.textContent = next.title
    if (next.thumb) {
      acThumbImg.src = next.thumb
      acThumb.style.display = ''
    } else {
      acThumbImg.removeAttribute('src')
      acThumb.style.display = 'none'
    }
    const endAt = performance.now() + secs * 1000
    const paintSecs = () => {
      const left = Math.max(0, Math.ceil((endAt - performance.now()) / 1000))
      acCount.textContent = String(left)
      acUnit.textContent = left === 1 ? 'second' : 'seconds'
      return left
    }
    paintSecs()
    acCard.hidden = false

    // Ring: starts as a closed circle and opens up as the time runs out.
    acRing.style.strokeDasharray = String(RING_C)
    acRing.style.transition = 'none'
    acRing.style.strokeDashoffset = '0'
    void acRing.getBoundingClientRect() // commit the closed state first
    acRing.style.transition = `stroke-dashoffset ${secs}s linear`
    acRing.style.strokeDashoffset = String(RING_C)

    acTimer = setInterval(() => {
      paintSecs()
      if (performance.now() >= endAt) {
        cancelCountdown()
        goNext(next.id)
      }
    }, 100)
  }

  // ── Gapless: buffer the autoplay video before this one ends ───────────────
  const videoUrlFor = (m, vid) =>
    `${VIDEO_BASE}/${encodeURIComponent(vid)}/${encodeURIComponent(m.videoFile)}`
  let prepared = null // { id, data: Promise }

  function preloadNext() {
    if (switching) return
    const settings = typeof getSettings === 'function' ? getSettings() : {}
    const noNext = loopOn || !nextVideo || settings.autoplay !== true
    // The OSSM only runs straight on when there is no countdown
    if (window.BxOssm && (noNext || Number(settings.autoplayDelaySecs) !== 0))
      BxOssm.queueNext(null)
    if (noNext || !video.nearEnd()) return
    const nextId = nextVideo.id
    if (!prepared || prepared.id !== nextId) {
      const entry = { id: nextId, data: loadVideoData(nextId), result: null }
      prepared = entry
      entry.data
        .then((d) => {
          entry.result = d
          if (prepared === entry) video.prepare(videoUrlFor(d.meta, nextId))
        })
        .catch(() => {}) // reported by goNext
    }
    const d = prepared.result
    if (d && window.BxOssm && Number(settings.autoplayDelaySecs) === 0)
      BxOssm.queueNext({
        data: d.bxSources[0].data,
        peaks: d.bxSources[0]._peaks,
        offsetSecs: typeof d.meta.offset === 'number' ? d.meta.offset / 1000 : 0,
        key: nextId,
      })
  }
  video.addEventListener('timeupdate', preloadNext)
  video.addEventListener('progress', preloadNext)

  async function goNext(nextId) {
    if (switching) return
    switching = true
    cancelCountdown()
    try {
      const early = prepared && prepared.id === nextId ? prepared.data : null
      prepared = null
      switchTo(await (early || loadVideoData(nextId)))
    } catch (e) {
      console.warn('Autoplay switch failed, loading page instead:', e)
      location.href = `watch.html?v=${encodeURIComponent(nextId)}`
    } finally {
      switching = false
    }
  }

  function handleEnded() {
    if (loopOn) {
      // Mobile has no right-click "loop", so offer it here.
      video.currentTime = 0
      video.play().catch(() => {})
      return
    }
    const s = typeof getSettings === 'function' ? getSettings() : {}
    if (s.autoplay !== true || !nextVideo) return
    const raw = Number(s.autoplayDelaySecs)
    const delay = Number.isFinite(raw) ? Math.min(60, Math.max(0, Math.round(raw))) : 5
    if (delay === 0) goNext(nextVideo.id)
    else startCountdown(delay, nextVideo)
  }

  acCard.querySelector('#autoplayCancel').addEventListener('click', cancelCountdown)
  acCard.querySelector('#autoplayNow').addEventListener('click', () => {
    if (nextVideo) goNext(nextVideo.id)
  })
  // Any interaction with the finished video (replay, seek) cancels the countdown
  video.addEventListener('play', cancelCountdown)
  video.addEventListener('seeking', cancelCountdown)

  // ── Create shared engine ────────────────────────────────────────────────────
  const engine = createPlayerEngine({
    video,
    canvas,
    bxWrap,
    userSettings,
    offsetSecs: typeof meta.offset === 'number' ? meta.offset / 1000 : 0,
    onSeeking,
    onSeeked,
    onCanPlay,
    onWaiting,
    onPlaying,
    onProgress,
    onFrame,
    onEnded: handleEnded,
  })

  engine.loadBxData(path, totalFrames, bxSources[0].effects || [], bxSources[0]._peaks || [])
  registerMenuToggles()

  // ── Auto-detect real duration from the video element ───────────────────────
  function onVideoMetadataLoaded() {
    if (!Number.isFinite(video.duration) || video.duration <= 0) return
    const realFrames = Math.round(video.duration * FPS)
    totalFrames = realFrames

    bxSources.forEach((src) => {
      src._path = buildPath(src.data, realFrames)
    })

    const activeIdx = bxSelect ? parseInt(bxSelect.value) || 0 : 0
    engine.loadBxData(bxSources[activeIdx]._path || path, realFrames, bxSources[activeIdx].effects || [], bxSources[activeIdx]._peaks || [])

    const statDur = document.getElementById('statDuration')
    const statFr = document.getElementById('statFrames')
    if (statDur) statDur.textContent = framesToTimecode(realFrames)
    if (statFr) statFr.textContent = realFrames.toLocaleString()
  }

  video.addEventListener('loadedmetadata', onVideoMetadataLoaded)
  if (Number.isFinite(video.duration) && video.duration > 0) onVideoMetadataLoaded()

  function wireMarkerClicks() {
    markerListEl.querySelectorAll('.marker-list-item').forEach((item) => {
      item.addEventListener('click', () => {
        video.currentTime = Math.max(
          0,
          parseInt(item.dataset.frame) / FPS + markerOffsetSecs,
        )
      })
    })
  }
  wireMarkerClicks()

  function rebuildMarkerList(newMarkers) {
    markerListEl.innerHTML = buildMarkerRows(newMarkers)
    wireMarkerClicks()
    document.getElementById('markerListTitle').textContent =
      `Markers (${newMarkers.length})`
    document.getElementById('sidebarMarkerCount').textContent =
      newMarkers.length
    document.getElementById('statsMarkerCount').textContent = newMarkers.length
    lastHighlightedMarker = -1
  }

  // ── BX file dropdown ────────────────────────────────────────────────────────
  function wireBxSelect() {
    if (!bxSelect) return
    bxSelect.addEventListener('change', () => {
      const src = bxSources[parseInt(bxSelect.value)]
      const newMarkers = markersFromData(src.data)
      const newPath = src._path || buildPath(src.data, totalFrames)
      engine.loadBxData(newPath, totalFrames, src.effects || [], src._peaks || [])
      activeMarkers = newMarkers
      document.getElementById('sidebarBxFile').textContent = src.file
      rebuildMarkerList(newMarkers)
    })
  }
  wireBxSelect()

  // ── Switch to another video without reloading the page ─────────────────────
  function bindDynamicDom() {
    curDepthEl = document.getElementById('curDepth')
    curFrameEl = document.getElementById('curFrame')
    markerListEl = document.getElementById('markerList')
    bxSelect = document.getElementById('bxSelect')
    markerOffsetSecs = typeof meta.offset === 'number' ? meta.offset / 1000 : 0
    wireMarkerClicks()
    wireBxSelect()
  }

  function switchTo(d) {
    if (window.BxOssm) BxOssm.handoff() // while the old path is still loaded
    ;({ meta, id, path, markers, totalFrames, bxSources } = d)
    activeMarkers = markers
    lastHighlightedMarker = -1

    // Swap the text/data panels; the player itself (and its listeners) stays.
    document.getElementById('videoInfo').innerHTML = buildInfoHTML(meta, id, markers)
    document.getElementById('playerSidebar').innerHTML = buildSidebarHTML(markers, bxSources)
    document.getElementById('bxSelectWrap').innerHTML = buildBxSelectHTML(bxSources)
    bindDynamicDom()

    // Show the loading overlay again until the new video can play
    hasCanPlayed = false
    if (videoLoadingOverlay) videoLoadingOverlay.removeAttribute('aria-hidden')
    if (videoLoadingProgressFill) videoLoadingProgressFill.style.width = '0%'
    if (videoLoadingProgressText) videoLoadingProgressText.textContent = 'Loading video…'
    onSeeked()

    // The first video's markup used a <source> child; drop it so it can never
    // win over the src we set below.
    const url = videoUrlFor(meta, id)
    const buffered = video.has(url)
    video.pause()
    if (!buffered) {
      video.drop()
      video.querySelectorAll('source').forEach((s) => s.remove())
      video.removeAttribute('src')
      video.load()
    }

    engine.setOffset(typeof meta.offset === 'number' ? meta.offset / 1000 : 0)
    engine.resetSmoothTime()
    engine.loadBxData(path, totalFrames, bxSources[0].effects || [], bxSources[0]._peaks || [])

    if (buffered) video.swap()
    else {
      video.src = url
      video.load()
    }
    engine.resizeCanvas()
    video.play().catch(() => {})

    markWatched(id)
    if (window.BxOssm) BxOssm.setVideoKey(id)
    document.title = `${meta.title || id} – BounceX Viewer`
    history.pushState({ v: id }, '', `watch.html?v=${encodeURIComponent(id)}`)
    loadMoreVideos(id, meta.tags || [])
  }

  playerApi = { switchTo }
}

// ── Sidebar Tab Switching ────────────────────────────────────────────────────

function switchSidebarTab(tab) {
  const bxTab = document.getElementById('sidebarTabBx')
  const moreTab = document.getElementById('sidebarTabMore')
  const bxPanel = document.getElementById('sidebarPanelBx')
  const morePanel = document.getElementById('sidebarPanelMore')

  if (tab === 'bx') {
    bxTab.classList.add('active')
    moreTab.classList.remove('active')
    bxPanel.classList.add('active')
    morePanel.classList.remove('active')
  } else {
    moreTab.classList.add('active')
    bxTab.classList.remove('active')
    morePanel.classList.add('active')
    bxPanel.classList.remove('active')
  }
}

// ── More Videos ──────────────────────────────────────────────────────────────
//
// How suggestions are chosen:
//   1. Every other video in the library is scored by how many tags it shares
//      with the current video (case-insensitive; this includes the type and
//      difficulty tags). Higher score first; equal scores are shuffled.
//   2. Videos you have already watched in this browser tab (sessionStorage
//      history, filled by every video you open or autoplay into) are moved to
//      the end of the list, dimmed. The first UNWATCHED video is the one shown
//      on top and the one autoplay plays next.
//   3. When every other video has been watched, the history restarts (only the
//      current video stays "watched") so autoplay can keep going without
//      immediately replaying the previous video.

/** Length in seconds of a video's meta, or null if unknown. */
function metaDurationSecs(m) {
  if (m.durationSecs > 0) return m.durationSecs
  if (m.duration > 0) return m.duration / 60
  const c = durMap[m._folder]
  return c && c.secs > 0 ? c.secs : null
}

async function loadMoreVideos(currentId, currentTags) {
  const container = document.getElementById('moreVideosList')
  if (!container) return
  nextVideo = null

  // Wire tab buttons now that DOM exists
  const bxTabBtn = document.getElementById('sidebarTabBx')
  const moreTabBtn = document.getElementById('sidebarTabMore')
  if (bxTabBtn) bxTabBtn.addEventListener('click', () => switchSidebarTab('bx'))
  if (moreTabBtn)
    moreTabBtn.addEventListener('click', () => switchSidebarTab('more'))

  try {
    const manifest = await fetchJSON(`${VIDEO_BASE}/manifest.json`)
    const otherIds = manifest.filter((id) => id !== currentId)

    if (otherIds.length === 0) {
      container.innerHTML =
        '<div style="color:var(--text3);font-size:0.75rem;font-family:var(--mono);padding:0.5rem 0">No other videos found.</div>'
      return
    }

    const metas = await Promise.all(
      otherIds.map((id) => {
        const url = `${VIDEO_BASE}/${encodeURIComponent(id)}/meta.json`
        return fetch(url, { cache: 'no-store' })
          .then((res) => {
            if (res.status === 404) return { title: id, _folder: id }
            if (!res.ok) return null
            return res.json().then((m) => ({ ...m, _folder: id }))
          })
          .catch(() => null)
      }),
    )
    const valid = metas.filter(Boolean)

    const tagSet = new Set((currentTags || []).map((t) => t.toLowerCase()))
    const scored = valid
      .map((m) => ({
        meta: m,
        score: (m.tags || []).filter((t) => tagSet.has(t.toLowerCase())).length,
        rnd: Math.random(), // tie-breaker: unbiased shuffle among equal scores
      }))
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.rnd - b.rnd))

    // Split into never-watched / already-watched
    let watched = new Set(getWatched())
    watched.add(currentId)
    let fresh = scored.filter((s) => !watched.has(s.meta._folder))
    if (fresh.length === 0) {
      // Seen everything: start a new cycle (current video stays "watched")
      setWatched([currentId])
      watched = new Set([currentId])
      fresh = scored
    }
    const seen = scored.filter((s) => watched.has(s.meta._folder))
    const ordered = [...fresh, ...seen]

    const top = fresh[0].meta
    nextVideo = {
      id: top._folder,
      title: top.title || top._folder,
      thumb: top.thumbnail
        ? `${VIDEO_BASE}/${encodeURIComponent(top._folder)}/${encodeURIComponent(top.thumbnail)}`
        : null,
    }

    container.innerHTML = ordered
      .slice(0, 5)
      .map(({ meta: m }) => {
        const folder = m._folder || m.videoId
        const thumbSrc = m.thumbnail
          ? `${VIDEO_BASE}/${encodeURIComponent(folder)}/${encodeURIComponent(m.thumbnail)}`
          : null
        const highlights = (m.highlightedTags || m.tags || []).slice(0, 2)
        const secs = metaDurationSecs(m)
        const dur = secs ? framesToTimecode(Math.round(secs * FPS)) : ''
        const isWatched = watched.has(folder)

        return `
        <a class="more-video-card${isWatched ? ' watched' : ''}" href="watch.html?v=${encodeURIComponent(folder)}"${isWatched ? ' title="Already watched"' : ''}>
          ${
            thumbSrc
              ? `<img class="more-video-thumb" src="${thumbSrc}" alt="" loading="lazy" onerror="this.style.display='none';this.nextSibling.style.display='flex'">`
              : ''
          }
          <div class="more-video-thumb-placeholder"${thumbSrc ? ' style="display:none"' : ''}>▶</div>
          <div class="more-video-info">
            <div class="more-video-title">${escHtml(m.title || folder)}</div>
            <div class="more-video-author">${escHtml(m.pathCreator || '')}</div>
            <div class="more-video-tags">
              ${highlights.map((t) => `<span class="more-video-tag">${escHtml(t)}</span>`).join('')}
              ${dur ? `<span class="more-video-tag" style="background:rgba(255,255,255,0.05);color:var(--text3);border-color:var(--border)">${dur}</span>` : ''}
            </div>
          </div>
        </a>`
      })
      .join('')
  } catch (e) {
    container.innerHTML =
      '<div style="color:var(--text3);font-size:0.75rem;font-family:var(--mono);padding:0.5rem 0">Could not load suggestions.</div>'
    console.warn('loadMoreVideos:', e)
  }
}
