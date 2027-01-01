---
"@waffle-os/runtime": patch
---

Programs with a large heap no longer slow down in Safari. WebKit copies all of a memory at each step once a page has several programs. A program with an adapter grew by one small step at a time, and so did every program near its maximum or near the limit of the page. Now all programs without threads grow in a few large steps. The memory that an adapter sees in `guest.bytes` and `guest.view` can therefore be longer than what the program has; `guest.holds` tells how far that goes.
