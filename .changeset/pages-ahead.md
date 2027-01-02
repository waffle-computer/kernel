---
"@waffle-os/runtime": patch
---

A program that reads a large file from its start to its end in small pieces waits for the disk much less often. Once a few of its pages are in memory, each question to the disk Worker brings more of them, up to 256 KiB at once. A read somewhere else in a file brings what it asks for and hardly more.
