---
"@waffle-os/runtime": patch
---

A preview shows an answer whose header or reason has a letter outside ASCII, such as `filename="café.pdf"`. Before, the page got an error instead of the answer. Header values now have one letter for each byte, both ways, as in `fetch` and in Node. That includes `Cookie` and `Set-Cookie`. 0.0.213 took a cookie as plain text, such as `日本`, and wrote it as UTF-8. Now that is refused: a host that keeps its own cookies has to turn text into UTF-8 bytes, one letter for each, and back.
