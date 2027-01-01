---
"@waffle-os/runtime": patch
---

Rust programs with threads now learn how many processors there are, from `std::thread::available_parallelism()` and from `num_cpus` 1.17.0. Both always said 1, so `rayon` and `tokio` started one thread.
