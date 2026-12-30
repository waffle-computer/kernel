---
"@waffle-os/runtime": patch
---

A program that maps an empty range of a graphics buffer no longer gets the bytes of one mapping for another. Empty results also no longer use up the room for results, so a program that maps many empty ranges keeps its connection.
