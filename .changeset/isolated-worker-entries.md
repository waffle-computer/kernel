---
"@waffle-os/runtime": patch
---

Vite builds now keep the runtime's Worker entry files free of exports. The program Worker no longer exposes its internal operations to other chunks. Program adapters keep their default exports.
