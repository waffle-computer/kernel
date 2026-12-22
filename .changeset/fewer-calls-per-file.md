---
"@waffle-os/runtime": patch
---

Programs that work on many files send the filesystem kernel fewer requests. A program that inherited its root directory asked for two file stats on every path, to learn whether it still had the root, and creating a file asked for the kind of file it had just created. The first answer is now kept, and the second comes with the open. Copying a tree of 200 files with `cp -r` takes 2,833 requests instead of 3,715.
