const CACHE_VERSION = "mt-cache-v194"
const APP_SHELL = [
  "./",
  "./index.html",
  "./spielplan.html",
  "./team.html",
  "./saison.html",
  "./impressum.html",
  "./datenschutz.html",
  "./mobile-nav.css",
  "./public-pages-theme.css?v=59",
  "./winter-theme.css?v=1",
  "./page-transition.css",
  "./public-page-ui.js",
  "./img/bg_pitch_bw.jpg",
  "./img/matchday-football-bg.jpg",
  "./img/matchtracker_banner_refresh.jpg",
  "./img/matchday-card-refresh.jpg",
  "./img/recap-tactics-overlay.png",
  "./img/icon-96.png",
  "./img/icon-192.png",
  "./manifest.json"
]

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(cache => cache.addAll(APP_SHELL))
  )
  self.skipWaiting()
})

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(key => key !== CACHE_VERSION)
          .map(key => caches.delete(key))
      )
    )
  )
  self.clients.claim()
})

self.addEventListener("push", event => {
  let message = {}
  try { message = event.data ? event.data.json() : {} } catch {}
  const url = message.url || "./index.html#ticker"
  event.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(windows => {
    // Suppress only while a visible window is actually showing the live ticker.
    // An open Start page or a background/stale tab must not swallow the push.
    const tickerIsActive = windows.some(client => {
      if(!client.url.startsWith(self.registration.scope) || client.visibilityState !== "visible")return false
      try{
        const page=new URL(client.url)
        return page.hash==="#ticker" || page.searchParams.has("live") || page.searchParams.has("guestTicker")
      }catch{return false}
    })
    if(tickerIsActive&&message.type!=="guest-ticker-approved")return
    return self.registration.showNotification(message.title || "Match Tracker", {
      body: message.body || "Es gibt Neuigkeiten zu einem Spiel.",
      icon: "./img/icon-192.png",
      badge: "./img/icon-192.png",
      tag: message.tag || "match-tracker-update",
      data: { url }
    })
  }))
})

self.addEventListener("notificationclick", event => {
  event.notification.close()
  const target = new URL(event.notification.data?.url || "./index.html#ticker", self.registration.scope).href
  event.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(async windows => {
    const sameOrigin = windows.find(client => client.url.startsWith(self.registration.scope))
    if(sameOrigin){
      await sameOrigin.navigate(target)
      return sameOrigin.focus()
    }
    return self.clients.openWindow(target)
  }))
})

self.addEventListener("fetch", event => {
  const { request } = event
  const url = new URL(request.url)

  if (request.method !== "GET") {
    return
  }

  if (url.origin !== self.location.origin) {
    return
  }

  if(url.pathname.startsWith("/push/")) return

  if (request.mode === "navigate") {
    const cacheKey = new URL(url.pathname, self.location.origin).href
    event.respondWith((async () => {
      const controller = new AbortController()
      let timeoutId
      try {
        // A stalled navigation leaves installed Android PWAs on their launch
        // splash (the large app icon). Fall back to the app shell promptly.
        const timeout = new Promise((_, reject) => {
          timeoutId = setTimeout(() => {
            controller.abort()
            reject(new Error("Navigation timed out"))
          }, 5000)
        })
        const response = await Promise.race([
          fetch(request, { cache: "no-cache", signal: controller.signal }),
          timeout
        ])
        if (response && response.status === 200 && response.type === "basic") {
          const cache = await caches.open(CACHE_VERSION)
          await cache.put(cacheKey, response.clone())
        }
        return response
      } catch {
        return await caches.match(cacheKey) || await caches.match("./index.html")
      } finally {
        clearTimeout(timeoutId)
      }
    })())
    return
  }

  event.respondWith(
    caches.match(request).then(cached => {
      if (cached) {
        return cached
      }

      return fetch(request).then(response => {
        if (!response || response.status !== 200 || response.type !== "basic") {
          return response
        }

        const cloned = response.clone()
        caches.open(CACHE_VERSION).then(cache => cache.put(request, cloned))
        return response
      })
    })
  )
})
