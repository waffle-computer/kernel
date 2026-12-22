(module
  ;; The kernel's shared memory and a guest's private one, copied by one instruction.
  (import "e" "kernel" (memory $k 1024 1024 shared))
  (import "e" "guest" (memory $g 16))
  (func (export "out") (param $to i32) (param $from i32) (param $n i32)
    (memory.copy $g $k (local.get $to) (local.get $from) (local.get $n)))
  (func (export "in") (param $to i32) (param $from i32) (param $n i32)
    (memory.copy $k $g (local.get $to) (local.get $from) (local.get $n))))
