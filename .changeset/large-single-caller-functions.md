---
"@waffle-os/runtime": patch
---

Keep functions of more than 10,000 IR nodes out of their only caller when optimizing a program. Large programs without fork, such as Blender, no longer fail staging because merged bodies outgrow Safari's optimizing tier.
