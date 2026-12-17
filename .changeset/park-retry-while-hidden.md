---
"@waffle-os/runtime": patch
---

A hidden page whose workspace is busy now parks as soon as the workspace is free. Before, a commit or a collection that took longer than 1.5 seconds, or a workspace mount under way, ended the park for good, and the page kept its workspace locked until it was shown and hidden again. The kernel now holds programs' requests for at most 1.5 seconds per attempt, lets them run in between, and tries again until it succeeds, the page returns, or the runtime is disposed or loses its workspaces.
