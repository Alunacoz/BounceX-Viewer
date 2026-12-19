/**
 * BounceX Viewer – Service Worker
 *
 * Video byte-range requests (seeking, moov discovery, buffering) pass straight
 * through to the network. The browser and server handle these natively — any SW
 * interception of Range requests corrupts the responses and breaks seeking.
 *
 * Everything else is fetched NETWORK-FIRST (so updates show up immediately)
 * and copied into a cache that is only used if the server is unreachable.
 */

// Cache name comes from the ?v= query on the registration URL (nav-config.js
// sets it from a value the server generates on every start). No file has to be
// rewritten at launch, so the working tree stays clean for `git pull`.
// (Deliberately a one-liner with its own name: the old `strip-cache-name` git
// filter deletes lines containing the previous variable name when committing.)
const CACHE_ID = 'bx-video-v' + (new URL(self.location.href).searchParams.get('v') || '0')

function isVideoRequest(url) {
  try {
    const u = new URL(url)
    const path = u.pathname
    if (!path.includes('/videos/')) return false
    return /\.(mp4|webm|mkv|m4v)(\?|$)/i.test(path)
  } catch {
    return false
  }
}

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((key) => key !== CACHE_ID)
              .map((key) => caches.delete(key)),
          ),
        ),
    ]),
  )
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return

  // Pass ALL video requests straight through — Range or not.
  // Caching a 10+ GB non-range response clones the entire response body,
  // which stalls the stream the browser is reading for moov atom discovery.
  if (isVideoRequest(request.url)) return

  // Only handle our own origin (fonts etc. are left to the browser).
  if (new URL(request.url).origin !== self.location.origin) return

  // NETWORK FIRST for everything else (pages, scripts, styles, config.json,
  // manifests...). The server is local, so this costs nothing, and it means a
  // new version of the app is picked up on the very next load: a cache-first
  // worker kept serving the previous version's HTML/CSS (and even config.json,
  // which carries the service-worker version) until a hard refresh. The cache
  // is only a fallback for when the server cannot be reached.
  event.respondWith(
    (async () => {
      try {
        const response = await fetch(request)
        if (response.ok && response.status === 200) {
          try {
            const cache = await caches.open(CACHE_ID)
            await cache.put(request, response.clone())
          } catch (_) {}
        }
        return response
      } catch (err) {
        const cached = await caches.match(request)
        if (cached) return cached
        throw err
      }
    })(),
  )
})
