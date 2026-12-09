/* ======================================================
   SERVICE WORKER - KASIR DZIKRA SPORT CENTER
   
   Caching Strategy:
   - Network First untuk API (Google Apps Script):
     Request online → update cache → return data
     Request offline → return cached data
   
   - Cache First untuk assets statis (HTML, CSS, JS, icons):
     Check cache first → return cached
     If not in cache → fetch from network → cache it
   
   - Stale While Revalidate untuk font CDN
   ====================================================== */

const CACHE_VERSION = 'kasir-v11';
const CACHE_ASSETS = `${CACHE_VERSION}-assets`;
const CACHE_API = `${CACHE_VERSION}-api`;
const CACHE_IMAGES = `${CACHE_VERSION}-images`;

const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/style.css',
  '/script.js',
  '/manifest.json',
  '/offline.html'
];

const EXTERNAL_ASSETS = [
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css'
];

/* ==================== INSTALL ==================== */
self.addEventListener('install', (event) => {
  console.log('[SW] Install event');
  event.waitUntil(
    caches.open(CACHE_ASSETS).then((cache) => {
      console.log('[SW] Caching assets');
      return cache.addAll(ASSETS_TO_CACHE).catch((err) => {
        console.warn('[SW] Some assets failed to cache (may be expected):', err);
      });
    })
  );
  self.skipWaiting();
});

/* ==================== ACTIVATE ==================== */
self.addEventListener('activate', (event) => {
  console.log('[SW] Activate event');
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames
          .filter((name) => name !== CACHE_ASSETS && name !== CACHE_API && name !== CACHE_IMAGES && !name.startsWith(CACHE_VERSION))
          .map((name) => {
            console.log('[SW] Deleting old cache:', name);
            return caches.delete(name);
          })
      );
    })
  );
  self.clients.claim();
});

/* ==================== FETCH ==================== */
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Skip non-GET requests
  if (request.method !== 'GET') {
    return;
  }

  // Google Apps Script API - Network First
  if (url.origin === 'script.google.com' || url.pathname.includes('macros')) {
    return event.respondWith(networkFirst(request, CACHE_API));
  }

  // External CDN (fonts, icons) - Stale While Revalidate
  if (EXTERNAL_ASSETS.some((asset) => url.href.startsWith(asset))) {
    return event.respondWith(staleWhileRevalidate(request));
  }

  // Local assets (HTML, CSS, JS) - Cache First
  if (request.destination === '' || 
      request.destination === 'document' || 
      request.destination === 'script' || 
      request.destination === 'style' ||
      url.pathname.endsWith('.html') ||
      url.pathname.endsWith('.css') ||
      url.pathname.endsWith('.js') ||
      url.pathname.endsWith('.json') ||
      url.pathname.endsWith('.png') ||
      url.pathname.endsWith('.jpg') ||
      url.pathname.endsWith('.jpeg') ||
      url.pathname.endsWith('.svg') ||
      url.pathname.endsWith('.webp') ||
      url.pathname.endsWith('.ico')) {
    return event.respondWith(cacheFirst(request, CACHE_ASSETS));
  }

  // Default - Network First
  event.respondWith(networkFirst(request, CACHE_API));
});

/* ==================== CACHE STRATEGIES ==================== */

/**
 * Network First: Try network first, fall back to cache
 * Good for: API calls, data that should be fresh
 */
function networkFirst(request, cacheName) {
  return fetch(request)
    .then((response) => {
      if (!response || response.status !== 200 || response.type === 'error') {
        return getFromCache(request, cacheName);
      }
      const responseToCache = response.clone();
      caches.open(cacheName).then((cache) => {
        cache.put(request, responseToCache);
      });
      return response;
    })
    .catch(() => {
      return getFromCache(request, cacheName);
    });
}

/**
 * Cache First: Check cache first, fall back to network
 * Good for: Static assets that rarely change
 */
function cacheFirst(request, cacheName) {
  return caches.match(request)
    .then((response) => {
      if (response) {
        return response;
      }
      return fetch(request)
        .then((response) => {
          if (!response || response.status !== 200 || response.type === 'error') {
            return new Response('Not found', { status: 404 });
          }
          const responseToCache = response.clone();
          caches.open(cacheName).then((cache) => {
            cache.put(request, responseToCache);
          });
          return response;
        })
        .catch(() => {
          return offlineResponse(request);
        });
    });
}

/**
 * Stale While Revalidate: Return cached immediately, 
 * update cache in background
 * Good for: CDN assets, fonts
 */
function staleWhileRevalidate(request) {
  return caches.match(request)
    .then((response) => {
      const fetchPromise = fetch(request).then((newResponse) => {
        if (newResponse && newResponse.status === 200) {
          const responseToCache = newResponse.clone();
          caches.open(CACHE_ASSETS).then((cache) => {
            cache.put(request, responseToCache);
          });
        }
        return newResponse;
      });

      return response || fetchPromise;
    })
    .catch(() => {
      return caches.match(request);
    });
}

/**
 * Get response from cache
 */
function getFromCache(request, cacheName) {
  return caches.open(cacheName)
    .then((cache) => {
      return cache.match(request);
    })
    .catch(() => {
      return offlineResponse(request);
    });
}

/**
 * Return offline page or fallback
 */
function offlineResponse(request) {
  if (request.destination === 'document') {
    return caches.match('/offline.html')
      .then((response) => response || new Response('Offline - Halaman tidak tersedia', { status: 503 }));
  }
  return new Response('Offline', { status: 503 });
}

/* ==================== MESSAGE HANDLING ==================== */
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
