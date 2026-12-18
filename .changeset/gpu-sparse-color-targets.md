---
"@waffle-os/runtime": patch
---

A render pipeline whose fragment state leaves a color target unused, by giving it the `Undefined` format, now reaches the browser with `null` at that location, as WebGPU's JavaScript API expects. Before, the hole became a target with no format, so `createRenderPipeline` threw and every draw with that pipeline failed with "No pipeline set". A hole that also sets a blend state is still refused, as Dawn refuses it.
