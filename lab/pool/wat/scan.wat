;; Finds the next 4 KiB page with a non-zero byte. Page numbers in, page number out.
(module
  (import "env" "memory" (memory 1))
  (func (export "next") (param $page i32) (param $end i32) (result i32)
    (local $p i32) (local $stop i32)
    (block $done
      (loop $pages
        (br_if $done (i32.ge_u (local.get $page) (local.get $end)))
        (local.set $p (i32.shl (local.get $page) (i32.const 12)))
        (local.set $stop (i32.add (local.get $p) (i32.const 4096)))
        (loop $chunk
          (if (v128.any_true
                (v128.or
                  (v128.or (v128.load (local.get $p)) (v128.load offset=16 (local.get $p)))
                  (v128.or (v128.load offset=32 (local.get $p)) (v128.load offset=48 (local.get $p)))))
            (then (return (local.get $page))))
          (local.set $p (i32.add (local.get $p) (i32.const 64)))
          (br_if $chunk (i32.lt_u (local.get $p) (local.get $stop))))
        (local.set $page (i32.add (local.get $page) (i32.const 1)))
        (br $pages)))
    (local.get $end)))
