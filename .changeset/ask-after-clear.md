---
"@waffle-os/runtime": patch
---

After the site's data was cleared, new pages can use the browser's file storage. In some versions of Chromium, a page that was open during the clear could break it for the whole site until the browser was started again. Also, a sync is never reported as saved once the browser has said that the site's data may be gone.
