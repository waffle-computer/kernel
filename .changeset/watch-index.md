---
"@waffle-os/runtime": patch
---

A file change no longer costs time for every open watch on its volume. The kernel files each folder watch under its folder and each file watch under its file, so a change visits only the watches it can reach. Recursive watches are still visited by every change. In a guest that creates 3,000 folders and watches each one before making the next, the creates took 1.6 to 3.9 s and now take 0.3 to 0.9 s, close to their cost with no watch open. What each watcher receives is unchanged.
