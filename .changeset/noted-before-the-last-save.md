---
"@waffle-os/runtime": patch
---

A page that is ended during its last save no longer loses changes without a word. It wrote its note about unsaved changes only after it had waited for that save, for up to 250 ms, and Chromium can end it in between when another tab asks for the same workspace. Now it writes the note as soon as the save has begun, and takes it away once everything is saved. A hidden page that gives its storage up does the same, so the next page also tells with `ChangesLostError` what a phone has cut off.
