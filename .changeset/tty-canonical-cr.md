---
"@waffle-os/runtime": patch
---

A carriage return kept as data in a canonical PTY line now echoes as ^M with control echo enabled. Visual erase clears both displayed columns, or none when control echo is off. Carriage returns translated to line endings still end the record.
