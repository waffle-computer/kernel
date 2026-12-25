---
"@waffle-os/runtime": patch
---

A clear of the site's data no longer breaks the browser's file storage when the page is busy at that moment, and does so far less often when the page has only just started. The disk Worker now finds out by itself that everything was cleared, instead of waiting for the page to say so. A page that was still starting during the clear hears of it too, and a start that the clear ends fails with `OWNER_LOST` and not with `EIO`. In WebKit that no longer takes eight seconds.

In Chromium before 161, two moments are left in which a clear can still break the site's file storage: between two file calls of a page that is starting, and in the first 20 seconds of a new site. A second clear or a restart of the browser repairs it.
