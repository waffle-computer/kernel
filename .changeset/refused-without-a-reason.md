---
"@waffle-os/runtime": patch
---

When the browser refuses a site's files and gives no reason, as Firefox can while the site's data is being cleared, the error of a start that fails now says so. Before, the error was about a mistake in Waffle's own code and didn't name the cause.
