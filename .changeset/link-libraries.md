---
"@waffle-os/runtime": patch
---

`linkedSource()` from `@waffle-os/runtime/programs` makes one program of a core and its libraries, each a file of its own. The page loads and joins them when the program first runs. [The guide](https://github.com/waffle-computer/kernel/blob/main/docs/guides/link-libraries.md) shows how to build the parts. It replaces `prepareLinkPlan` and `linkedWorkerHooks`.

An error of a program that can't run now has the `code` `"ENOEXEC"` in `onLoad`.
