;; Between a program and its imports, for a measurement: every call to one of five imports is made as often again as the
;; globals say, with the same arguments, and in the end nothing is different. So the slope of a command's time over those
;; numbers is what one call costs in the middle of that command. Kinds that open something close it again.
(module
  (import "calls" "open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32 i32) (result i32)))
  (import "calls" "close" (func $close (param i32) (result i32)))
  (import "calls" "dup" (func $dup (param i32 i32 i32) (result i32)))
  (import "calls" "stat" (func $stat (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "calls" "mask" (func $mask (param i32 i32 i32) (result i32)))
  ;; A word of the program's memory.
  (import "calls" "peek" (func $peek (param i32) (result i32)))
  ;; How often again.
  (import "again" "open" (global $againOpen (mut i32)))
  (import "again" "dup" (global $againDup (mut i32)))
  (import "again" "stat" (global $againStat (mut i32)))
  (import "again" "mask" (global $againMask (mut i32)))
  ;; Calls of the program that were made again.
  (import "seen" "open" (global $seenOpen (mut i32)))
  (import "seen" "dup" (global $seenDup (mut i32)))
  (import "seen" "stat" (global $seenStat (mut i32)))
  (import "seen" "mask" (global $seenMask (mut i32)))
  (import "seen" "close" (global $seenClose (mut i32)))

  ;; Bytes 16 to 40 of a program are below everything that the linker places, and nobody reads them.
  (func (export "open") (param $dir i32) (param $follow i32) (param $path i32) (param $length i32) (param $flags i32) (param $rights i64) (param $more i64) (param $status i32) (param $mode i32) (param $out i32) (result i32)
    (local $result i32) (local $fd i32) (local $left i32)
    (local.set $result (call $open (local.get $dir) (local.get $follow) (local.get $path) (local.get $length) (local.get $flags) (local.get $rights) (local.get $more) (local.get $status) (local.get $mode) (local.get $out)))
    ;; What was asked to be new is not new a second time.
    (if (i32.or (local.get $result) (i32.and (local.get $flags) (i32.const 4))) (then (return (local.get $result))))
    (global.set $seenOpen (i32.add (global.get $seenOpen) (i32.const 1)))
    (if (i32.eqz (local.tee $left (global.get $againOpen))) (then (return (local.get $result))))
    ;; The first one says which descriptor all of them get.
    (if (call $open (local.get $dir) (local.get $follow) (local.get $path) (local.get $length) (local.get $flags) (local.get $rights) (local.get $more) (local.get $status) (local.get $mode) (i32.const 16)) (then (unreachable)))
    (drop (call $close (local.tee $fd (call $peek (i32.const 16)))))
    (loop $once
      (if (call $open (local.get $dir) (local.get $follow) (local.get $path) (local.get $length) (local.get $flags) (local.get $rights) (local.get $more) (local.get $status) (local.get $mode) (i32.const 16)) (then (unreachable)))
      (if (call $close (local.get $fd)) (then (unreachable)))
      (br_if $once (local.tee $left (i32.sub (local.get $left) (i32.const 1)))))
    (local.get $result))

  (func (export "dup") (param $fd i32) (param $target i32) (param $flags i32) (result i32)
    (local $left i32)
    (if (local.tee $left (global.get $againDup)) (then
      (loop $once
        (if (call $close (call $dup (local.get $fd) (i32.const 10) (i32.const 1))) (then (unreachable)))
        (br_if $once (local.tee $left (i32.sub (local.get $left) (i32.const 1)))))))
    (global.set $seenDup (i32.add (global.get $seenDup) (i32.const 1)))
    (call $dup (local.get $fd) (local.get $target) (local.get $flags)))

  (func (export "stat") (param $dir i32) (param $flags i32) (param $path i32) (param $length i32) (param $out i32) (param $size i32) (result i32)
    (local $left i32)
    (if (local.tee $left (global.get $againStat)) (then
      (loop $once
        (drop (call $stat (local.get $dir) (local.get $flags) (local.get $path) (local.get $length) (local.get $out) (local.get $size)))
        (br_if $once (local.tee $left (i32.sub (local.get $left) (i32.const 1)))))))
    (global.set $seenStat (i32.add (global.get $seenStat) (i32.const 1)))
    (call $stat (local.get $dir) (local.get $flags) (local.get $path) (local.get $length) (local.get $out) (local.get $size)))

  ;; The change, and back to what was before, as libc does it around `fork`.
  (func (export "mask") (param $how i32) (param $set i32) (param $old i32) (result i32)
    (local $left i32)
    (if (local.get $set) (then
      (if (local.tee $left (global.get $againMask)) (then
        (loop $once
          (drop (call $mask (local.get $how) (local.get $set) (i32.const 32)))
          (drop (call $mask (i32.or (i32.const 2) (i32.and (local.get $how) (i32.const 0x100))) (i32.const 32) (i32.const 0)))
          (br_if $once (local.tee $left (i32.sub (local.get $left) (i32.const 1)))))))
      (global.set $seenMask (i32.add (global.get $seenMask) (i32.const 1)))))
    (call $mask (local.get $how) (local.get $set) (local.get $old)))

  (func (export "close") (param $fd i32) (result i32)
    (global.set $seenClose (i32.add (global.get $seenClose) (i32.const 1)))
    (call $close (local.get $fd)))
)
