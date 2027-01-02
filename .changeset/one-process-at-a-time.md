---
"@waffle-os/runtime": patch
---

A Worker that has just been given a process gets no second one while another Worker rests. When a program there ended or went to sleep at that moment, both processes shared one processor until one of them ended.
