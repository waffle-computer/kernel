---
"@waffle-os/runtime": patch
---

`linkedSource()` from `@waffle-os/runtime/programs` makes one program of a core and its libraries, each a file of its own. The page loads and joins them when the program first runs. [The guide](https://github.com/waffle-computer/kernel/blob/main/docs/guides/link-libraries.md) shows how to build the parts. It replaces `prepareLinkPlan` and `linkedWorkerHooks`.

When the page refuses what it has loaded for a program, the start now fails with `EIO` instead of `ENOEXEC`, and the error in `onLoad` has the `code` `"ENOEXEC"`. A shell no longer reads the next load as a script.
