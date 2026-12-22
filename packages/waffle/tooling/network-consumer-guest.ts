import wabt from "wabt"

const DNS_QUERY = String.raw`\12\34\01\00\00\01\00\00\00\00\00\00\05guest\04test\00\00\01\00\01`
const DNS_QUERY_BYTES = 28
/** `runtime_net` IPv4 addresses: domain, big-endian port, address. */
const DNS_SERVER = String.raw`\01\00\35\7f\00\00\01`
const PEER = String.raw`\01\0f\a0\c6\33\64\07`

/**
 * A command that sends one DNS query to the kernel's forwarder and one datagram to 198.51.100.7:4000,
 * and waits for both answers. Each failed step exits with its own code: the step's base plus the
 * socket (1), send (2) or receive (3), or 4 for a wrong answer.
 */
export async function networkConsumerGuest(): Promise<Uint8Array> {
  const compiler = await wabt()
  const module = compiler.parseWat(
    "network-guest.wat",
    `(module
    (import "runtime_net" "socket" (func $socket (param i32 i32 i32 i32) (result i32)))
    (import "runtime_net" "sendto" (func $sendto (param i32 i32 i32 i32 i32 i32 i32) (result i32)))
    (import "runtime_net" "recvfrom" (func $recvfrom (param i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (data (i32.const 64) "${DNS_SERVER}")
    (data (i32.const 80) "${PEER}")
    (data (i32.const 128) "${DNS_QUERY}")
    (data (i32.const 192) "ping")
    (func $check (param $failed i32) (param $code i32)
      (if (local.get $failed) (then (call $exit (local.get $code)))))
    ;; Sends $length bytes at $bytes to $address, then receives the answer at 1024.
    (func $exchange (param $bytes i32) (param $length i32) (param $address i32) (param $base i32)
      (call $check (call $socket (i32.const 1) (i32.const 2) (i32.const 17) (i32.const 0))
        (i32.add (local.get $base) (i32.const 1)))
      (call $check (call $sendto (i32.load (i32.const 0)) (local.get $bytes) (local.get $length)
          (i32.const 0) (local.get $address) (i32.const 7) (i32.const 4))
        (i32.add (local.get $base) (i32.const 2)))
      (call $check (call $recvfrom (i32.load (i32.const 0)) (i32.const 1024) (i32.const 512)
          (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 8) (i32.const 12))
        (i32.add (local.get $base) (i32.const 3)))
      (call $check (i32.ne (i32.load (i32.const 8)) (local.get $length))
        (i32.add (local.get $base) (i32.const 4))))
    (func (export "_start")
      (call $exchange (i32.const 128) (i32.const ${DNS_QUERY_BYTES}) (i32.const 64) (i32.const 10))
      (call $check (i32.ne (i32.load (i32.const 1024)) (i32.const 0x80813412)) (i32.const 14))
      (call $exchange (i32.const 192) (i32.const 4) (i32.const 80) (i32.const 20))
      (call $check (i32.ne (i32.load (i32.const 1024)) (i32.const 0x70696e67)) (i32.const 24))))`,
  )
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}
