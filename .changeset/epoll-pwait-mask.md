---
"@waffle-os/runtime": patch
---

`epoll_pwait` now restores the caller's signal mask when the host fails during the wait. Before, the call returned an errno but left its temporary mask installed, so signals the program had not blocked could stay blocked for good. A signal the restored mask lets through is delivered before the call returns, and a failure with no errno of its own returns `EIO` instead of trapping the guest.
