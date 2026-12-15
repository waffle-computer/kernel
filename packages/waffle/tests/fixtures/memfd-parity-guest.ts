import wabt from "wabt"
import { EINVAL, ENOSYS, EPERM } from "../../core/control/errno.js"
import { FileSeal, MemfdFlag } from "../../core/wasi/memfd-seals.js"

const EXPECTED_HOST_SEALS = FileSeal.SHRINK | FileSeal.GROW | FileSeal.WRITE | FileSeal.SEAL
const EXPECTED_WX_SEALS =
  FileSeal.EXEC | FileSeal.SHRINK | FileSeal.GROW | FileSeal.WRITE | FileSeal.FUTURE_WRITE

/** Helper WAT functions shared by both memfd parity guests. */
const COMMON_HELPERS = `
  ;; Format "proc/self/fd/<fd>" into ptr 2048 and return byte length.
  (func $fmtProcFd (param $fd i32) (result i32)
    (local $len i32)
    (local $d1 i32)
    (local $d0 i32)
    ;; "proc/self/fd/" = 13 bytes
    (memory.copy (i32.const 2048) (i32.const 512) (i32.const 13))
    (local.set $len (i32.const 13))
    (if (i32.ge_u (local.get $fd) (i32.const 10))
      (then
        (local.set $d1 (i32.div_u (local.get $fd) (i32.const 10)))
        (local.set $d0 (i32.rem_u (local.get $fd) (i32.const 10)))
        (i32.store8 (i32.add (i32.const 2048) (local.get $len)) (i32.add (i32.const 48) (local.get $d1)))
        (local.set $len (i32.add (local.get $len) (i32.const 1)))
        (i32.store8 (i32.add (i32.const 2048) (local.get $len)) (i32.add (i32.const 48) (local.get $d0)))
        (local.set $len (i32.add (local.get $len) (i32.const 1))))
      (else
        (i32.store8 (i32.add (i32.const 2048) (local.get $len)) (i32.add (i32.const 48) (local.get $fd)))
        (local.set $len (i32.add (local.get $len) (i32.const 1)))))
    (local.get $len))

  ;; Assert buf[0..len] equals expected[0..expLen] or exit with $code.
  (func $assertBytesEq (param $buf i32) (param $len i32) (param $exp i32) (param $expLen i32) (param $code i32)
    (local $i i32)
    (if (i32.ne (local.get $len) (local.get $expLen))
      (then (call $exit (local.get $code))))
    (block $done
      (loop $cmp
        (br_if $done (i32.ge_u (local.get $i) (local.get $len)))
        (if (i32.ne
              (i32.load8_u (i32.add (local.get $buf) (local.get $i)))
              (i32.load8_u (i32.add (local.get $exp) (local.get $i))))
          (then (call $exit (local.get $code))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $cmp))))

  ;; readlink("/proc/self/fd/<fd>") into 2560 (cap 512), returning byte length.
  (func $readlinkFd (param $fd i32) (result i32)
    (local $pathLen i32)
    (local.set $pathLen (call $fmtProcFd (local.get $fd)))
    (call $assertEq
      (call $readlink (i32.const 3) (i32.const 2048) (local.get $pathLen) (i32.const 2560) (i32.const 512) (i32.const 2552))
      (i32.const 0)
      (i32.const 201))
    (i32.load (i32.const 2552)))
`

const PARITY_WAT = `(module
  (import "runtime_fs" "memfd_create" (func $memfd (param i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "fd_get_seals" (func $getSeals (param i32 i32) (result i32)))
  (import "runtime_fs" "fd_add_seals" (func $addSeals (param i32 i32) (result i32)))
  (import "runtime_fs" "fd_filestat_ext" (func $fstatExt (param i32 i32 i32) (result i32)))
  (import "runtime_fs" "fd_filestat_set_mode" (func $fchmod (param i32 i32) (result i32)))
  (import "runtime_proc" "dup" (func $dup (param i32) (result i32)))
  (import "runtime_net" "socketpair" (func $pair (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "sendmsg" (func $sendmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "recvmsg" (func $recvmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open" (func $pathOpen (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_readlink" (func $readlink (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)

  ;; Data table:
  ;; 512: "proc/self/fd/" (13)
  (data (i32.const 512) "proc/self/fd/")
  ;; 544: "a\\00b" (3)
  (data (i32.const 544) "a\\00b")
  ;; 560: invalid UTF-8 [0xff, 0xfe, 0x80, 0x61] (4)
  (data (i32.const 560) "\\ff\\fe\\80a")
  ;; 576: expected "/memfd:\\ff\\fe\\80a (deleted)" (21)
  (data (i32.const 576) "/memfd:\\ff\\fe\\80a (deleted)")
  ;; 624: leading UTF-8 BOM [0xef, 0xbb, 0xbf, 'b', 'o', 'm'] (6)
  (data (i32.const 624) "\\ef\\bb\\bfbom")
  ;; 640: expected "/memfd:\\ef\\bb\\bfbom (deleted)" (23)
  (data (i32.const 640) "/memfd:\\ef\\bb\\bfbom (deleted)")
  ;; 688: expected "/memfd: (deleted)" (17)
  (data (i32.const 688) "/memfd: (deleted)")
  ;; 720: "x" (1)
  (data (i32.const 720) "x")

  (func $assertEq (param $got i32) (param $want i32) (param $code i32)
    (if (i32.ne (local.get $got) (local.get $want))
      (then (call $exit (local.get $code)))))

  ${COMMON_HELPERS}

  (func (export "_start")
    (local $fd1 i32)
    (local $fd2 i32)
    (local $dupFd i32)
    (local $reopenFd i32)
    (local $recvFd i32)
    (local $len i32)

    ;; 1. Embedded NUL -> EINVAL; 250-byte name -> EINVAL; EXEC|NOEXEC_SEAL -> EINVAL; HUGETLB -> ENOSYS.
    (call $assertEq (call $memfd (i32.const 544) (i32.const 3) (i32.const 0) (i32.const 16)) (i32.const ${EINVAL}) (i32.const 10))
    (memory.fill (i32.const 1024) (i32.const 97) (i32.const 250))
    (call $assertEq (call $memfd (i32.const 1024) (i32.const 250) (i32.const 0) (i32.const 16)) (i32.const ${EINVAL}) (i32.const 11))
    (call $assertEq (call $memfd (i32.const 720) (i32.const 1) (i32.const ${MemfdFlag.EXEC | MemfdFlag.NOEXEC_SEAL}) (i32.const 16)) (i32.const ${EINVAL}) (i32.const 12))
    (call $assertEq (call $memfd (i32.const 720) (i32.const 1) (i32.const ${MemfdFlag.HUGETLB}) (i32.const 16)) (i32.const ${ENOSYS}) (i32.const 13))

    ;; 2. Empty name -> "/memfd: (deleted)" and mode 0777.
    (call $assertEq (call $memfd (i32.const 720) (i32.const 0) (i32.const 0) (i32.const 16)) (i32.const 0) (i32.const 14))
    (local.set $fd1 (i32.load (i32.const 16)))
    (local.set $len (call $readlinkFd (local.get $fd1)))
    (call $assertBytesEq (i32.const 2560) (local.get $len) (i32.const 688) (i32.const 17) (i32.const 15))
    (call $assertEq (call $fstatExt (local.get $fd1) (i32.const 3200) (i32.const 96)) (i32.const 0) (i32.const 16))
    (call $assertEq (i32.and (i32.load (i32.const 3268)) (i32.const 511)) (i32.const 511) (i32.const 17))
    (call $assertEq (call $close (local.get $fd1)) (i32.const 0) (i32.const 18))

    ;; 3. Invalid UTF-8 name across original, dup, and O_RDONLY reopen via /proc/self/fd/N.
    (call $assertEq (call $memfd (i32.const 560) (i32.const 4) (i32.const ${MemfdFlag.ALLOW_SEALING}) (i32.const 16)) (i32.const 0) (i32.const 20))
    (local.set $fd1 (i32.load (i32.const 16)))
    (local.set $len (call $readlinkFd (local.get $fd1)))
    (call $assertBytesEq (i32.const 2560) (local.get $len) (i32.const 576) (i32.const 21) (i32.const 21))

    (local.set $dupFd (call $dup (local.get $fd1)))
    (if (i32.lt_s (local.get $dupFd) (i32.const 0)) (then (call $exit (i32.const 22))))
    (local.set $len (call $readlinkFd (local.get $dupFd)))
    (call $assertBytesEq (i32.const 2560) (local.get $len) (i32.const 576) (i32.const 21) (i32.const 23))

    ;; Reopen O_RDONLY via /proc/self/fd/<fd1>: readlink matches, get_seals ok, add_seals -> EPERM.
    (local.set $len (call $fmtProcFd (local.get $fd1)))
    (call $assertEq
      (call $pathOpen (i32.const 3) (i32.const 1) (i32.const 2048) (local.get $len) (i32.const 0) (i64.const 0x200026) (i64.const 0) (i32.const 0) (i32.const 20))
      (i32.const 0)
      (i32.const 24))
    (local.set $reopenFd (i32.load (i32.const 20)))
    (local.set $len (call $readlinkFd (local.get $reopenFd)))
    (call $assertBytesEq (i32.const 2560) (local.get $len) (i32.const 576) (i32.const 21) (i32.const 25))
    (call $assertEq (call $getSeals (local.get $reopenFd) (i32.const 24)) (i32.const 0) (i32.const 26))
    (call $assertEq (i32.load (i32.const 24)) (i32.const 0) (i32.const 27))
    (call $assertEq (call $addSeals (local.get $reopenFd) (i32.const ${FileSeal.SHRINK})) (i32.const ${EPERM}) (i32.const 28))
    (call $assertEq (call $close (local.get $reopenFd)) (i32.const 0) (i32.const 29))
    (call $assertEq (call $close (local.get $dupFd)) (i32.const 0) (i32.const 30))
    (call $assertEq (call $close (local.get $fd1)) (i32.const 0) (i32.const 31))

    ;; 4. Leading UTF-8 BOM reusing the same fd slot (proves no stale readlink cache) + SCM_RIGHTS.
    (call $assertEq (call $memfd (i32.const 624) (i32.const 6) (i32.const ${MemfdFlag.ALLOW_SEALING}) (i32.const 16)) (i32.const 0) (i32.const 32))
    (local.set $fd2 (i32.load (i32.const 16)))
    (call $assertEq (local.get $fd2) (local.get $fd1) (i32.const 33))
    (local.set $len (call $readlinkFd (local.get $fd2)))
    (call $assertBytesEq (i32.const 2560) (local.get $len) (i32.const 640) (i32.const 23) (i32.const 34))

    (call $assertEq (call $pair (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 32)) (i32.const 0) (i32.const 35))
    (call $assertEq
      (call $sendmsg (i32.load (i32.const 32)) (i32.const 720) (i32.const 1) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 40))
      (i32.const 0)
      (i32.const 36))
    (call $assertEq
      (call $recvmsg (i32.load (i32.const 36)) (i32.const 724) (i32.const 1) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 44) (i32.const 1) (i32.const 48) (i32.const 52) (i32.const 56))
      (i32.const 0)
      (i32.const 37))
    (call $assertEq (i32.load (i32.const 56)) (i32.const 1) (i32.const 38))
    (local.set $recvFd (i32.load (i32.const 44)))
    (local.set $len (call $readlinkFd (local.get $recvFd)))
    (call $assertBytesEq (i32.const 2560) (local.get $len) (i32.const 640) (i32.const 23) (i32.const 39))
    (call $assertEq (call $close (local.get $recvFd)) (i32.const 0) (i32.const 40))
    (call $assertEq (call $close (local.get $fd2)) (i32.const 0) (i32.const 41))
    (call $assertEq (call $close (i32.load (i32.const 32))) (i32.const 0) (i32.const 42))
    (call $assertEq (call $close (i32.load (i32.const 36))) (i32.const 0) (i32.const 43))

    ;; 5. MFD_NOEXEC_SEAL: mode 0666, F_SEAL_EXEC, fchmod exec blocked, further seals allowed.
    (call $assertEq (call $memfd (i32.const 720) (i32.const 1) (i32.const ${MemfdFlag.NOEXEC_SEAL}) (i32.const 16)) (i32.const 0) (i32.const 50))
    (local.set $fd1 (i32.load (i32.const 16)))
    (call $assertEq (call $fstatExt (local.get $fd1) (i32.const 3200) (i32.const 96)) (i32.const 0) (i32.const 51))
    (call $assertEq (i32.and (i32.load (i32.const 3268)) (i32.const 511)) (i32.const 438) (i32.const 52))
    (call $assertEq (call $getSeals (local.get $fd1) (i32.const 24)) (i32.const 0) (i32.const 53))
    (call $assertEq (i32.load (i32.const 24)) (i32.const ${FileSeal.EXEC}) (i32.const 54))
    (call $assertEq (call $fchmod (local.get $fd1) (i32.const 448)) (i32.const ${EPERM}) (i32.const 55))
    (call $assertEq (call $fchmod (local.get $fd1) (i32.const 384)) (i32.const 0) (i32.const 56))
    (call $assertEq (call $addSeals (local.get $fd1) (i32.const ${FileSeal.SHRINK})) (i32.const 0) (i32.const 57))
    (call $assertEq (call $close (local.get $fd1)) (i32.const 0) (i32.const 58))

    ;; 6. W^X F_SEAL_EXEC on executable memfd implies SHRINK|GROW|WRITE|FUTURE_WRITE.
    (call $assertEq (call $memfd (i32.const 720) (i32.const 1) (i32.const ${MemfdFlag.ALLOW_SEALING}) (i32.const 16)) (i32.const 0) (i32.const 60))
    (local.set $fd1 (i32.load (i32.const 16)))
    (call $assertEq (call $addSeals (local.get $fd1) (i32.const ${FileSeal.EXEC})) (i32.const 0) (i32.const 61))
    (call $assertEq (call $getSeals (local.get $fd1) (i32.const 24)) (i32.const 0) (i32.const 62))
    (call $assertEq (i32.load (i32.const 24)) (i32.const ${EXPECTED_WX_SEALS}) (i32.const 63))
    (i32.store (i32.const 800) (i32.const 720))
    (i32.store (i32.const 804) (i32.const 1))
    (call $assertEq (call $write (local.get $fd1) (i32.const 800) (i32.const 1) (i32.const 808)) (i32.const ${EPERM}) (i32.const 64))
    (call $assertEq (call $fchmod (local.get $fd1) (i32.const 438)) (i32.const ${EPERM}) (i32.const 65))
    (call $assertEq (call $fchmod (local.get $fd1) (i32.const 493)) (i32.const 0) (i32.const 66))
    (call $assertEq (call $close (local.get $fd1)) (i32.const 0) (i32.const 67))
  )
)`

const HOST_RECEIVER_WAT = `(module
  (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
  (import "runtime_net" "connect" (func $connect (param i32 i32 i32) (result i32)))
  (import "runtime_net" "recvmsg" (func $recvmsg (param i32 i32 i32 i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "fd_get_seals" (func $getSeals (param i32 i32) (result i32)))
  (import "runtime_fs" "fd_add_seals" (func $addSeals (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_readlink" (func $readlink (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_filestat_set_size" (func $ftruncate (param i32 i64) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 2)

  (data (i32.const 512) "proc/self/fd/")
  (data (i32.const 160) "\\03/service")
  (data (i32.const 720) "x")

  (func $assertEq (param $got i32) (param $want i32) (param $code i32)
    (if (i32.ne (local.get $got) (local.get $want))
      (then (call $exit (local.get $code)))))

  (func $assertNonZero (param $got i32) (param $code i32)
    (if (i32.eqz (local.get $got))
      (then (call $exit (local.get $code)))))

  (func $writeAllStdout (param $ptr i32) (param $len i32)
    (local $off i32)
    (local $n i32)
    (block $done
      (loop $more
        (br_if $done (i32.ge_u (local.get $off) (local.get $len)))
        (i32.store (i32.const 800) (i32.add (local.get $ptr) (local.get $off)))
        (i32.store (i32.const 804) (i32.sub (local.get $len) (local.get $off)))
        (call $assertEq (call $write (i32.const 1) (i32.const 800) (i32.const 1) (i32.const 808)) (i32.const 0) (i32.const 90))
        (local.set $n (i32.load (i32.const 808)))
        (call $assertNonZero (local.get $n) (i32.const 91))
        (local.set $off (i32.add (local.get $off) (local.get $n)))
        (br $more))))

  ${COMMON_HELPERS}

  (func (export "_start")
    (local $sock i32)
    (local $fd i32)
    (local $linkLen i32)
    (local $n i32)

    (call $assertEq (call $socket (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 0)) (i32.const 0) (i32.const 10))
    (local.set $sock (i32.load (i32.const 0)))
    (call $assertEq (call $connect (local.get $sock) (i32.const 160) (i32.const 9)) (i32.const 0) (i32.const 11))
    (call $assertEq
      (call $recvmsg (local.get $sock) (i32.const 724) (i32.const 1) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 20) (i32.const 1) (i32.const 24) (i32.const 28) (i32.const 32))
      (i32.const 0)
      (i32.const 12))
    (call $assertEq (i32.load (i32.const 32)) (i32.const 1) (i32.const 13))
    (local.set $fd (i32.load (i32.const 20)))

    ;; Verify F_GET_SEALS == SHRINK|GROW|WRITE|SEAL and F_ADD_SEALS -> EPERM.
    (call $assertEq (call $getSeals (local.get $fd) (i32.const 64)) (i32.const 0) (i32.const 14))
    (call $assertEq (i32.load (i32.const 64)) (i32.const ${EXPECTED_HOST_SEALS}) (i32.const 15))
    (call $assertEq (call $addSeals (local.get $fd) (i32.const ${FileSeal.EXEC})) (i32.const ${EPERM}) (i32.const 16))

    ;; Verify write and truncate are denied.
    (i32.store (i32.const 800) (i32.const 720))
    (i32.store (i32.const 804) (i32.const 1))
    (call $assertNonZero (call $write (local.get $fd) (i32.const 800) (i32.const 1) (i32.const 808)) (i32.const 17))
    (call $assertNonZero (call $ftruncate (local.get $fd) (i64.const 0)) (i32.const 18))

    ;; Emit [u32 linkLen][linkBytes][fileBytes read sequentially from initial offset 0].
    (local.set $linkLen (call $readlinkFd (local.get $fd)))
    (i32.store (i32.const 2548) (local.get $linkLen))
    (call $writeAllStdout (i32.const 2548) (i32.const 4))
    (call $writeAllStdout (i32.const 2560) (local.get $linkLen))

    (block $eof
      (loop $readMore
        (i32.store (i32.const 800) (i32.const 4096))
        (i32.store (i32.const 804) (i32.const 16384))
        (call $assertEq (call $read (local.get $fd) (i32.const 800) (i32.const 1) (i32.const 808)) (i32.const 0) (i32.const 19))
        (local.set $n (i32.load (i32.const 808)))
        (br_if $eof (i32.eqz (local.get $n)))
        (call $writeAllStdout (i32.const 4096) (local.get $n))
        (br $readMore)))

    (call $assertEq (call $close (local.get $fd)) (i32.const 0) (i32.const 20))
    (call $assertEq (call $close (local.get $sock)) (i32.const 0) (i32.const 21))
  )
)`

async function compileWat(name: string, watSource: string): Promise<Uint8Array<ArrayBuffer>> {
  const mod = (await wabt()).parseWat(name, watSource)
  try {
    return new Uint8Array(mod.toBinary({}).buffer)
  } finally {
    mod.destroy()
  }
}

export function buildMemfdParityWasm(): Promise<Uint8Array<ArrayBuffer>> {
  return compileWat("memfd-parity.wat", PARITY_WAT)
}

export function buildHostMemfdReceiverWasm(): Promise<Uint8Array<ArrayBuffer>> {
  return compileWat("host-memfd-receiver.wat", HOST_RECEIVER_WAT)
}
