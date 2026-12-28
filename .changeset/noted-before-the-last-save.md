---
"@waffle-os/runtime": patch
---

The next page now also hears of changes that were lost because the browser ended a page during its last save. That page wrote its note about unsaved changes only after it had waited for the save, for up to 250 ms, and Chromium can end it in between when another tab asks for the same workspace. Now it writes the note right after it has asked for the save, and takes it away if everything is saved while it is still there. A hidden page that gives its storage up does the same, so `ChangesLostError` also tells what a phone has cut off. A page that loses its workspace during its last save, before its app can hear of it, now leaves a note as well. Only a page that is ended before that note is written still loses changes without a word.
