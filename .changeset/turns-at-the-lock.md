---
"@waffle-os/runtime": patch
---

While one program writes much at once, other programs and the page no longer wait until the whole write is over. They have their turn between two steps of it.

A lock on a file, and a file that `epoll` watches, stay as they were when the program that changes them is ended in the middle of the change.
