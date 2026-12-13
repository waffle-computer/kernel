---
"@waffle-os/runtime": patch
---

In noncanonical mode with control echo enabled, a PTY now displays a literal line feed as ^J and a carriage return as ^M. A carriage return translated to a line feed still echoes as a line break. The guest receives the same input bytes.
