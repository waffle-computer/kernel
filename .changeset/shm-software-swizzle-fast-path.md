---
"@waffle-os/runtime": patch
---

Optimize SHM software display BGRA-to-RGBA swizzle with split opaque and premultiplied `Uint32Array` word loops, an exact 256-entry reciprocal unpremultiply LUT, and unaligned byte fallbacks.
