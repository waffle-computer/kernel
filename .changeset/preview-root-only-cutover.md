---
"@waffle-os/runtime": patch
---

Remove same-origin mounted preview mode (`@waffle-os/runtime/preview/sw`, `createPreviewServiceWorker`, `MountPreviewOptions`, `PreviewRouter.onMessage`, and mounted socket/request frames) so `@waffle-os/runtime/preview` supports separate-origin root previews only. Keep `activated()` exported from `@waffle-os/runtime/preview`, simplify `PreviewOptions` to `{ originForPort(port: number): string }`, and handle browsers where `Request.prototype.body` is `undefined` (Firefox) in `PreviewHostRelay.fetch`.
