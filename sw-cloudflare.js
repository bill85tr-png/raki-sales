const CACHE = "cloudflare-drive-raki-sales-v1";
const SHELL = ["/", "/Index.html", "/manifest.json", "/icon-192.png", "/icon-512.png"];
const CDN = new Set(["cdn.jsdelivr.net","cdnjs.cloudflare.com","fonts.googleapis.com","fonts.gstatic.com"]);
self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map(async path => {
      try { await cache.add(new Request(path,{cache:"reload"})); } catch (_) {}
    }));
    await self.skipWaiting();
  })());
});
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const names=await caches.keys();
    await Promise.all(names.filter(n=>n.startsWith("cloudflare-drive-") && n!==CACHE).map(n=>caches.delete(n)));
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", event => {
  const request = event.request, url = new URL(request.url);
  // OAuth, Drive traffic, and all non-GET traffic must never be cached.
  if (request.method !== "GET" || (url.origin===self.location.origin && url.pathname.startsWith("/auth/"))) return;
  const isLocal=url.origin===self.location.origin && SHELL.includes(url.pathname);
  const isExternal=CDN.has(url.hostname) && ["script","style","font"].includes(request.destination);
  if(!isLocal && !isExternal) return;
  event.respondWith((async()=>{
    const cache=await caches.open(CACHE);
    try {
      const response=await fetch(request);
      if (response.ok || response.type==="opaque") await cache.put(request,response.clone()).catch(()=>{});
      return response;
    } catch (error) {
      const saved=await cache.match(request,{ignoreSearch:isLocal});
      if(saved) return saved;
      if(request.mode==="navigate" && isLocal) {
        const fallback=await cache.match("/");
        if(fallback) return fallback;
      }
      throw error;
    }
  })());
});
