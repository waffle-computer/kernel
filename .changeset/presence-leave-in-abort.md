---
"@waffle-os/runtime": patch
---

`leave()` now ends a workspace's presence for good when the app calls it from an abort listener, on the start's signal or on the lease's. The page used to go on as a follower, a parked page or a joining one, and could keep a lock request it never let go.
