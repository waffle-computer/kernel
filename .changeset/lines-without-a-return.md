---
"@waffle-os/runtime": patch
---

A preview shows the answer of a server that ends the lines of its head without a carriage return, as `printf 'HTTP/1.1 200 OK\n\nhi'` does. Before, the page heard that the server gave no answer.
