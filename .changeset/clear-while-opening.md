---
"@waffle-os/runtime": patch
---

Firefox can wait for a sleeping disk Worker when you clear a site's data while a workspace opens. The page now wakes the Worker again if Firefox is still waiting after the first wake.
