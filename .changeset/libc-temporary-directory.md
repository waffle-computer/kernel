---
"@waffle-os/runtime": patch
---

Waffle libc 0.4.39 exposes `P_tmpdir` as `"/tmp"` to C programs using the GNU, BSD or X/Open interfaces. This lets programs such as GNU nano compile against the standard header. Converting whole seconds to a broken-down time now clears the nanosecond field.
