---
"@waffle-os/runtime": patch
---

After a save that failed, the next start can find a block of that save that the device doesn't give any more. It tells the page that changes may be missing, and goes on. When the power went in the middle of the very next save, a file that had been saved before could be lost too. Now the start first makes sure that the save it goes on from stays, and only then writes new files.
