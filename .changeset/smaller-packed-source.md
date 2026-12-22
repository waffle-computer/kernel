---
"@waffle-os/runtime": patch
---

Ship TypeScript that bundles smaller. Constants are written as their values, unused constant tables can be dropped, and private member names are shortened. To read a stack trace with its original names, run `node node_modules/@waffle-os/runtime/dist/scripts/stack-names.js trace.txt`.
