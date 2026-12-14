(module
  (type $routine (func (param i32) (result i32)))
  (import "env" "memory" (memory 2 16 shared))
  (import "wasi" "thread-spawn" (func (param i32) (result i32)))
  (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
  (global $sp (mut i32) (i32.const 65536))
  (global $tls (mut i32) (i32.const 0))
  (global $memory_base i32 (i32.const 0))
  (table 2 2 funcref)
  (elem (i32.const 1) func $routine)
  (export "_start" (func $_start))
  (export "wasi_thread_start" (func $wasi_thread_start))
  (start $init)
  (func $init
    block
      block
        block
          i32.const 70000
          i32.const 0
          i32.const 1
          i32.atomic.rmw.cmpxchg
          br_table 0 1 2
        end
        i32.const 65536
        i32.const 0
        i32.const 4
        memory.init $rodata
        i32.const 65600
        global.set $tls
        i32.const 65600
        i32.const 0
        i32.const 8
        memory.init $tdata
        i32.const 65616
        i32.const 0
        i32.const 64
        memory.fill
        i32.const 70000
        i32.const 2
        i32.atomic.store
        i32.const 70000
        i32.const -1
        memory.atomic.notify
        drop
        br 1
      end
      i32.const 70000
      i32.const 1
      i64.const -1
      memory.atomic.wait32
      drop
    end
    data.drop $rodata)
  (func $fork (result i32)
    ;; A counter in memory witnesses that the callback body was not re-entered.
    (drop (i32.atomic.rmw.add (i32.const 16) (i32.const 1)))
    (drop (memory.atomic.wait64 offset=64 (i32.const 0) (i64.const 1) (i64.const 0)))
    (call $suspend (i32.const 1024) (i32.const 32768)))
  (func $routine (type $routine) (param i32) (result i32)
    call $fork)
  (func $copy_tls (export "copy_tls") (param i32)
    local.get 0
    global.set $tls
    local.get 0
    i32.const 0
    i32.const 8
    memory.init $tdata)
  (func $wasi_thread_start (param i32 i32)
    local.get 1
    i32.load
    global.set $sp
    local.get 1
    i32.load offset=4
    global.set $tls
    local.get 1
    i32.load offset=12
    local.get 1
    i32.load offset=8
    call_indirect (type $routine)
    (call $finish)
    (i32.store (i32.const 32) (local.get 0))
    (i32.store (i32.const 36) (local.get 1)))
  (func $_start
    i32.const 65680
    i32.const 0
    i32.const 1
    i32.atomic.rmw.cmpxchg
    if
      unreachable
    end
    call $main
    call $finish)
  (func $finish (param i32)
    (i32.store (i32.const 20) (local.get 0))
    (i32.store (i32.const 24) (global.get $sp))
    (i32.store (i32.const 28) (global.get $tls)))
  (func $main (result i32)
    call $fork)
  (data $rodata "abcd")
  (data $tdata "\07\00\00\00\00\00\00\00"))
