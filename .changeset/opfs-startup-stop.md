---
"@waffle-os/runtime": patch
---

If an OPFS worker fails to start and refuses to stop, Waffle retries shutdown before allowing another runtime on the page. A failed catalog worker also keeps its lock and handle permit until shutdown succeeds.
