;; One module with both memories, for engines that let a module have more than one.
(module
  (import "program" "memory" (memory $program 1))
  (import "kernel" "memory" (memory $kernel 1 65536 shared))
  (func $write (param $from i32) (param $to i32) (param $n i32)
    (memory.copy $kernel $program (local.get $to) (local.get $from) (local.get $n)))
  (func $read (param $from i32) (param $to i32) (param $n i32)
    (memory.copy $program $kernel (local.get $to) (local.get $from) (local.get $n)))
  (func (export "write_two_memories") (param $times i32) (param $from i32) (param $to i32) (param $n i32)
    (loop $again (call $write (local.get $from) (local.get $to) (local.get $n)) (br_if $again (local.tee $times (i32.sub (local.get $times) (i32.const 1))))))
  (func (export "read_two_memories") (param $times i32) (param $from i32) (param $to i32) (param $n i32)
    (loop $again (call $read (local.get $from) (local.get $to) (local.get $n)) (br_if $again (local.tee $times (i32.sub (local.get $times) (i32.const 1)))))))
