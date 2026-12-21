---
"@waffle-os/runtime": patch
"@waffle-os/relay": patch
---

Wafflify now builds lazy rewind bodies in a companion module when a program forks. It also drops redundant branch hints from rewind bodies and simplifies uniform branches. Rebuild prepared programs with Wafflify revision 7 for continuation ABI 2 and `waffleHostInterface` 10.
