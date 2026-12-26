---
"@waffle-os/runtime": patch
---

A page no longer crashes in WebKit when the module of an adapter can't be loaded because the server answers with an HTML page. And a program that starts while its adapter is still loaded ahead asks for the module again when that fails. Before, its start failed too.
