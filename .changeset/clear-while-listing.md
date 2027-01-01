---
"@waffle-os/runtime": patch
---

A page that starts in the middle of a clear of the site's data looks at the site's folder once more before it lists it, and before it looks up or makes a file in it. Before, it could do so in the old folder, and Chromium then refused the site's files to every page until the browser was started again. Chromium 159 can still do so in rare cases.
