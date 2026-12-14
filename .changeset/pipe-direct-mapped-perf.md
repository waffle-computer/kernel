---
"@waffle-os/runtime": patch
---

Speed up small anonymous pipe transfers by mapping eligible rings in child and sibling workers. Reads skip unused writer slots, and each transfer sends one wake notification.
