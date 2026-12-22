;; The kernel's side: it has only the shared memory. 64 bytes come and go in registers.
(module
  (import "kernel" "memory" (memory 1 65536 shared))
  (func (export "put") (param $at i32) (param $a v128) (param $b v128) (param $c v128) (param $d v128)
    (v128.store (local.get $at) (local.get $a))
    (v128.store offset=16 (local.get $at) (local.get $b))
    (v128.store offset=32 (local.get $at) (local.get $c))
    (v128.store offset=48 (local.get $at) (local.get $d)))
  (func (export "get") (param $at i32) (result v128 v128 v128 v128)
    (v128.load (local.get $at))
    (v128.load offset=16 (local.get $at))
    (v128.load offset=32 (local.get $at))
    (v128.load offset=48 (local.get $at))))
