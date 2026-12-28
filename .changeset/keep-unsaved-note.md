---
"@waffle-os/runtime": patch
---

Keep the warning about unsaved changes when a page closes during `dispose()` and the disk fails before the app hears about it. If local storage has room for a new note but cannot hold its loss marker, keep the previous note and marker together.
