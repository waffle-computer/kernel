/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope
if (typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope) {
  self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()))
  self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()))
}
export {}
