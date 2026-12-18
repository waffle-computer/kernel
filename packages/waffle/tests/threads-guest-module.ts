const unsigned = (value: number): number[] => {
  const bytes: number[] = []
  do {
    const next = Math.floor(value / 128)
    bytes.push((value & 127) | (next ? 128 : 0))
    value = next
  } while (value)
  return bytes
}
const signed = (value: bigint): number[] => {
  const bytes: number[] = []
  for (;;) {
    const byte = Number(value & 127n)
    value >>= 7n
    const done = (value === 0n && !(byte & 64)) || (value === -1n && Boolean(byte & 64))
    bytes.push(byte | (done ? 0 : 128))
    if (done) return bytes
  }
}
const text = (value: string) => {
  const bytes = Array.from(new TextEncoder().encode(value))
  return unsigned(bytes.length).concat(bytes)
}
const vector = (items: number[][]) => unsigned(items.length).concat(...items)
const section = (id: number, bytes: number[]) => [id].concat(unsigned(bytes.length), bytes)
export const i32 = (value: number) => [0x41].concat(signed(BigInt(value)))
export const i64 = (value: bigint) => [0x42].concat(signed(value))
export const call = (index: number) => [0x10].concat(unsigned(index))
export const store = (address: number, value: number[]) => i32(address).concat(value, [0x36, 2, 0])
export const notify = (address: number) => i32(address).concat(i32(8), [0xfe, 0, 2, 0, 0x1a])
export const wait32Result = (address: number, timeout: bigint, expected = 0) =>
  i32(address).concat(i32(expected), i64(timeout), [0xfe, 1, 2, 0])
export const wait64Result = (address: number, timeout: bigint) =>
  i32(address).concat(i64(0n), i64(timeout), [0xfe, 2, 3, 0])
export const wait32 = (address: number, expected = 0) =>
  wait32Result(address, -1n, expected).concat([0x1a])
export const wait64 = (address: number) => wait64Result(address, -1n).concat([0x1a])

export const DROP = [0x1a]
export const UNREACHABLE = 0x00
export const I32_EQ = 0x46
const I32_NE = 0x47
const RETURN = 0x0f
export const END = 0x0b
const IF_EMPTY = [0x04, 0x40]
const LOOP_EMPTY = [0x03, 0x40]
/** A branch from inside an `if` back to the loop around it. */
const BR_LOOP_FROM_IF = [0x0c, 1]
const LOCAL_GET = 0x20
const I32_ATOMIC_LOAD = [0xfe, 0x10, 2, 0]
const I32_ATOMIC_STORE = [0xfe, 0x17, 2, 0]
const I32_ATOMIC_ADD = [0xfe, 0x1e, 2, 0]

export const spawnImport = { module: "wasi", name: "thread-spawn", params: [0x7f] }
/** EAGAIN, negated: how `thread-spawn` answers a spawn past a thread cap. */
export const SPAWN_AGAIN = -6
const BACKOFF_NS = 1_000_000n

export const local = (index: number) => [LOCAL_GET, index]
export const load = (address: number) => i32(address).concat([0x28, 2, 0])
export const atomicLoad = (address: number) => i32(address).concat(I32_ATOMIC_LOAD)
/** Store `value` at `address` and wake every waiter on it. */
export function signal(address: number, value = 1) {
  return i32(address).concat(i32(value), I32_ATOMIC_STORE, notify(address))
}
/** Add one to the word at `address` and wake every waiter on it. */
export function count(address: number) {
  return i32(address).concat(i32(1), I32_ATOMIC_ADD, DROP, notify(address))
}
export function when(condition: number[], body: number[]) {
  return condition.concat(IF_EMPTY, body, [END])
}
/** Run `body` while `condition` holds, testing it first. */
export function whileTrue(condition: number[], body: number[]) {
  return LOOP_EMPTY.concat(when(condition, body.concat(BR_LOOP_FROM_IF)), [END])
}
/** Run `body` in a `try_table` whose `catch_all` catches everything; either way, go on after it. */
export function swallow(body: number[]) {
  return [0x02, 0x40, 0x1f, 0x40, 1, 2, 0].concat(body, [END, END])
}
/** The thread whose start argument is `argument` runs `body` and returns. */
export function role(argument: number, body: number[]) {
  return when(local(1).concat(i32(argument), [I32_EQ]), body.concat([RETURN]))
}
export function requireEqual(value: number[], expected: number) {
  return when(value.concat(i32(expected), [I32_NE]), [UNREACHABLE])
}
/** `thread-spawn` is import 0 in every generated threaded guest. */
export function spawn(argument: number) {
  return i32(argument).concat(call(0))
}
/**
 * Store `spawned`'s result at `address`, and spawn again after a short backoff while refused.
 * `refused`, when given, counts the refusals.
 */
export function retryWhileRefused(
  address: number,
  spawned: number[],
  backoff: number,
  refused?: number,
) {
  const counted = refused === undefined ? [] : count(refused)
  return LOOP_EMPTY.concat(
    store(address, spawned),
    when(
      load(address).concat(i32(SPAWN_AGAIN), [I32_EQ]),
      counted.concat(wait32Result(backoff, BACKOFF_NS), DROP, BR_LOOP_FROM_IF),
    ),
    [END],
  )
}
export interface GuestFunctionImport {
  module?: string
  name: string
  params: number[]
  result?: boolean
}
/**
 * Original binary generator. No external compiler or stored guest artifact is needed. `dispatch`
 * is the body of an exported `__waffle_signal_dispatch`, which returns libc's dispatch flags.
 */
export function guestModule(
  input: {
    imports?: GuestFunctionImport[]
    initial?: number[]
    secondary?: number[]
    start?: number[]
    dispatch?: number[]
    mutableI32s?: number
  } = {},
): Uint8Array<ArrayBuffer> {
  const imports = input.imports ?? []
  const types = imports.map((entry) =>
    [0x60].concat(
      unsigned(entry.params.length),
      entry.params,
      entry.result === false ? [0] : [1, 0x7f],
    ),
  )
  types.push([0x60, 0, 0], [0x60, 2, 0x7f, 0x7f, 0])
  const functions = imports.map((entry, index) =>
    text(entry.module ?? "wasi_snapshot_preview1").concat(text(entry.name), [0], unsigned(index)),
  )
  functions.push(text("env").concat(text("memory"), [2, 3, 2], unsigned(512)))
  const n = imports.length
  // Type indices after the imports' own: () -> (), the thread entry and the dispatcher.
  const [voidType, threadType, dispatchType] = [n, n + 1, n + 2]
  const bodies = [input.initial ?? [], input.secondary ?? []]
  const typeIndices = [voidType, threadType]
  if (input.start) {
    bodies.push(input.start)
    typeIndices.push(voidType)
  }
  const exported = [
    text("_start").concat([0], unsigned(n)),
    text("wasi_thread_start").concat([0], unsigned(n + 1)),
  ]
  if (input.dispatch) {
    types.push([0x60, 0, 1, 0x7f])
    exported.push(text("__waffle_signal_dispatch").concat([0], unsigned(n + bodies.length)))
    bodies.push(input.dispatch)
    typeIndices.push(dispatchType)
  }
  const sections = [
    section(1, vector(types)),
    section(2, vector(functions)),
    section(3, vector(typeIndices.map((index) => unsigned(index)))),
  ]
  if (input.mutableI32s) {
    const globals = Array.from({ length: input.mutableI32s }, () => [0x7f, 1, 0x41, 0, 0x0b])
    sections.push(section(6, vector(globals)))
  }
  sections.push(section(7, vector(exported)))
  if (input.start) sections.push(section(8, unsigned(n + 2)))
  sections.push(
    section(
      10,
      vector(
        bodies.map((body) => {
          const bytes = [0].concat(body, [0x0b])
          return unsigned(bytes.length).concat(bytes)
        }),
      ),
    ),
  )
  return new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0].concat(...sections))
}
