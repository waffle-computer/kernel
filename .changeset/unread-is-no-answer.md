---
"@waffle-os/runtime": patch
---

When a disk can't read one of the two records that a saved volume starts from, and the way by the other one has lost files, the volume now looks again and stays closed until the record can be read. Until now it opened without those files, and the next save wrote over the record that still led to them. When nothing seems to be missing, it opens as before, but the first save asks for that record once more. If it can be read by then and is newer, the save leaves it alone and the page opens the volume anew. And after a loss, when the disk couldn't read a block of an earlier try to go on, saves from that try could come back later and take the place of newer ones, or saving stopped for good. Now neither happens. What was in the old `/tmp` is freed also when the disk gave its entry only at a second try. Until now that room was lost for good.
