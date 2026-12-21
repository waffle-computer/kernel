---
"@waffle-os/runtime": patch
---

Record continuation transport `prepare`, `restore`, and `begin` state only after the FIFO send succeeds so a throwing `PREPARE` send cannot leak `entry.parent` or leave an unhandled `prepared` rejection during rollback.
