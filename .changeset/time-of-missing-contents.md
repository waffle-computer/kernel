---
"@waffle-os/runtime": patch
---

When startup cannot read the last save's contents and a root or log record, the warning now gives the time before that save. An unknown time no longer suggests that every file was lost. New files also skip numbers that an earlier mount may have used.
