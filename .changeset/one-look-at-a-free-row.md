---
"@waffle-os/runtime": patch
---

Making a file or emptying one takes 3 to 5% less time in Safari and Bun. The checks that keep two files from sharing one place in the file tables had made it slower there.
