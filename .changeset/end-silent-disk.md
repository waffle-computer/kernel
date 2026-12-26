---
"@waffle-os/runtime": patch
---

A page now hears of a clear of the site's data also when its disk Worker can't say it any more. In Chromium (159 and 161 at least), the call that closes a file from before a clear may never return. A hidden page that was shown again then got no answer from its disk and no `onOwnershipLost`, and its `dispose()` took about 20 seconds. `eraseCorrupt()` never settled when the clear came right before that call.

The page now looks itself whether the site was cleared. When that is certain, and its disk Worker has said nothing for a second, it ends that Worker. `onOwnershipLost` then hears `"storage-lost"`, and `eraseCorrupt()` fails with `OWNER_LOST`. A browser that only gives no answer, or that has ended a connection for another reason, ends nothing.
