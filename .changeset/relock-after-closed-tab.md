---
"@waffle-os/runtime": patch
---

A hidden page that parked its storage no longer loses its running programs when it is shown right after another tab of the workspace closed. That tab's Worker could still hold the workspace lock for a few milliseconds, and the page ended as `superseded` although nobody had written anything. It now waits up to a second for the Worker of a closed tab to end and resumes if the files are unchanged. A workspace that another open tab uses still ends the page at once.
