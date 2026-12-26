/*
 * 링크박스(LinkBox) Service Worker
 * - 앱 셸을 미리 캐시해 오프라인에서도 열린다.
 * - 같은 출처 GET 요청은 네트워크 우선(항상 최신), 실패 시 캐시로 대체.
 * - Android PWA 공유 타깃(manifest.webmanifest의 share_target)으로 열린
 *   './?title=...&text=...&url=...' 내비게이션도 index.html로 응답한다.
 */
var CACHE = 'linkbox-v1.0.0';

var ASSETS = [
  './',
  './index.html',
  './css/styles.css',
  './js/db.js',
  './js/sources.js',
  './js/samples.js',
  './js/app.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(function (cache) {
        return cache.addAll(ASSETS);
      })
      .then(function () {
        return self.skipWaiting();
      })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (keys) {
        return Promise.all(
          keys
            .filter(function (k) {
              return k !== CACHE;
            })
            .map(function (k) {
              return caches.delete(k);
            })
        );
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  var url;
  try {
    url = new URL(req.url);
  } catch (e) {
    return;
  }
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then(function (res) {
        if (res && res.ok && res.type === 'basic') {
          var copy = res.clone();
          caches.open(CACHE).then(function (cache) {
            cache.put(req, copy);
          });
        }
        return res;
      })
      .catch(function () {
        return caches.match(req, { ignoreSearch: true }).then(function (cached) {
          if (cached) return cached;
          if (req.mode === 'navigate') {
            return caches.match('./index.html').then(function (idx) {
              if (idx) return idx;
              return new Response('오프라인 상태입니다. 연결을 확인한 뒤 다시 열어 주세요.', {
                status: 503,
                headers: { 'Content-Type': 'text/plain; charset=utf-8' }
              });
            });
          }
          return new Response('', { status: 504 });
        });
      })
  );
});
