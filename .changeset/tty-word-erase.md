---
"@waffle-os/runtime": patch
---

With canonical mode and extended input enabled, PTYs now honor the word erase key (Ctrl-W by default). It removes trailing separators and the preceding word from the line being edited.
