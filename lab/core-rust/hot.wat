;; Loops around single calls, as a program would make them. Each returns how many answers were not `want`.
(module
  (import "program" "memory" (memory 1))
  (import "runtime_fs" "path_open_mode" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32 i32) (result i32)))
  (import "runtime_fs" "path_filestat_ext" (func $stat (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "runtime_proc" "fd_dup" (func $dup (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "signal_mask" (func $mask (param i32 i32 i32) (result i32)))
  (func (export "nothing") (param $n i32) (result i32)
    (loop $again
      (br_if $again (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))
    (i32.const 0))
  (func (export "stat") (param $n i32) (param $path i32) (param $bytes i32) (param $want i32) (result i32) (local $wrong i32)
    (loop $again
      (local.set $wrong (i32.add (local.get $wrong) (i32.ne (local.get $want)
        (call $stat (i32.const -2) (i32.const 1) (local.get $path) (local.get $bytes) (i32.const 8192) (i32.const 96)))))
      (br_if $again (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))
    (local.get $wrong))
  (func (export "open") (param $n i32) (param $path i32) (param $bytes i32) (param $flags i32) (result i32) (local $wrong i32)
    (loop $again
      (local.set $wrong (i32.add (local.get $wrong) (i32.ne (i32.const 0)
        (call $open (i32.const -2) (i32.const 1) (local.get $path) (local.get $bytes) (local.get $flags) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 420) (i32.const 4096)))))
      (local.set $wrong (i32.add (local.get $wrong) (i32.ne (i32.const 0) (call $close (i32.load (i32.const 4096))))))
      (br_if $again (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))
    (local.get $wrong))
  (func (export "dup") (param $n i32) (param $fd i32) (result i32) (local $wrong i32)
    (loop $again
      (local.set $wrong (i32.add (local.get $wrong) (i32.ne (i32.const 0) (call $close (call $dup (local.get $fd) (i32.const 0) (i32.const 0))))))
      (br_if $again (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))
    (local.get $wrong))
  (func (export "mask") (param $n i32) (param $change i32) (result i32) (local $wrong i32)
    (loop $again
      (i64.store (i32.const 2048) (i64.extend_i32_u (i32.shl (i32.and (local.get $n) (local.get $change)) (i32.const 11))))
      (local.set $wrong (i32.add (local.get $wrong) (i32.ne (i32.const 0) (call $mask (i32.const 2) (i32.const 2048) (i32.const 2056)))))
      (br_if $again (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))
    (local.get $wrong))
)
