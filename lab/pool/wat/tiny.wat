;; The smallest program: one page of memory, leaves through an import.
(module
  (import "env" "exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func (export "_start") (call $exit (i32.const 7))))
