---
"@waffle-os/runtime": patch
---

In Safari, a page could stand still while a program slept in a blocking call, for as long as the program slept. A sleeping program now wakes briefly from time to time, every ten seconds at most, so that garbage collection can go on.
