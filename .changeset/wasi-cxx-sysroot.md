---
"@waffle-os/runtime": patch
---

Pass `--cpp` to `build-wasi-libc.sh` to install libc++ alongside Waffle libc for either Preview 1 target. The build helpers now support C++ with or without exceptions. Waffle libc `waffle-v0.4.19` also opens directory streams close-on-exec.
