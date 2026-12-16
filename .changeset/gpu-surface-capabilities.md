---
"@waffle-os/runtime": patch
---

Guests can call `wgpuSurfaceGetCapabilities`: the reply lists the presentable formats with the browser's preferred canvas format first, the supported texture usages, FIFO presentation and the opaque and premultiplied alpha modes. Configuring a surface in the preferred format lets the browser present it without a format conversion.
