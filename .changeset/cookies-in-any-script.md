---
"@waffle-os/runtime": patch
---

A preview whose page stores a cookie with text such as Japanese keeps working. Every request with that cookie failed with 502 before. The server now gets the cookie as UTF-8, as from a browser.
