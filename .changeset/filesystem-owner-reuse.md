---
"@waffle-os/runtime": patch
---

Keep a long-running program alive however many commands it starts. After about 4,095 filesystem lanes, which commands and threads both use, the end of a command could cut a running program off from its filesystem. A program that called `popen` without a `/bin/sh` ended with exit code 1 after about 4,090 calls. `VfsIdentity` no longer has `ownerStates`: each identity's own revocation word says whether it is revoked. A command that fails to start also no longer leaves its thread park record in the page.
