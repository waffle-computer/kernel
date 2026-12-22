;; Recurses until the stack is gone and calls the kernel at every depth.
(module
  (import "env" "call" (func $call))
  (func $down (export "down") (param i64 i64 i64 i64)
    (call $call)
    (call $down (local.get 3) (local.get 2) (local.get 1) (local.get 0))
    (call $call)))
