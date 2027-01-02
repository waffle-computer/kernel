---
"@waffle-os/runtime": patch
---

`loadWafflifyPreparation({ storeNotes: address })` prepares a program so that it notes where it writes in shared memory. A host can then find what the program changed in a shared mapping. Programs prepared without the option come out exactly as before.
