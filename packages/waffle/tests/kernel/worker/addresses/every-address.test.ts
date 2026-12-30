/**
 * Each import with each of its addresses in the page that the program got last, inside a memory that was large enough before.
 * It has to answer what it answers for a low address. For an address behind that page it answers the same as for one far outside.
 */
import { expect } from "bun:test"
import {
  RUNTIME_FS_SIGNATURES,
  RUNTIME_NET_SIGNATURES,
  RUNTIME_PROC_SIGNATURES,
  WASI_PREVIEW1_SIGNATURES,
} from "../../../../core/preview1-abi.ts"
import { Kind, SHAPES } from "../../../../kernel/lane/shapes.ts"
import { sh } from "../driver.ts"
import { Misc, Op } from "../../../../kernel/worker/wasm-code.ts"
import {
  PROGRAM_MAX_MEMORY_PAGES,
  SHARED_MEMORY_MAX_PAGES,
} from "../../../../memory/shared-memory-limits.ts"
import { holderAmong, RetentionProbe } from "../../../precise-retainers.ts"
import { bootReleased } from "../../check.ts"
import { testReleased } from "../../program-tests.ts"
import { sceneOf } from "../../scene.ts"
import { build, call, constant, DROP, type Import, type Shape, wide } from "../module.ts"
import { type Argument, CALLS, Fd, LEFT_OUT, Low, Name, RIGHTS, text } from "./calls.ts"

const IMPORTS = new Map(
  Object.entries({
    wasi_snapshot_preview1: WASI_PREVIEW1_SIGNATURES,
    runtime_fs: RUNTIME_FS_SIGNATURES,
    runtime_proc: RUNTIME_PROC_SIGNATURES,
    runtime_net: RUNTIME_NET_SIGNATURES,
  }).flatMap(([module, signatures]) =>
    Array.from(signatures, ([name, signature]): [string, Import] => [
      name,
      { module, name, ...signature },
    ]),
  ),
)
const PAGE = 65536
/** What memory a program has. */
interface Room {
  readonly first: number
  /** So many that the memory gets more than that, for the page after them. */
  readonly more: number
  readonly shape?: Partial<Shape>
}
const USUAL: Room = { first: 2, more: 10 }
/** Of a program with threads. Its last page is above 2 GiB, where an address is no signed number of 32 bits any more. */
const LARGE: Room = {
  first: PROGRAM_MAX_MEMORY_PAGES + 1,
  more: 2 ** 15,
  shape: { shared: true, most: SHARED_MEMORY_MAX_PAGES },
}
enum Where {
  LOW = "low",
  LAST_PAGE = "last page",
  BEHIND = "behind",
  FAR = "far",
}
const LOW = 8192
function placeOf(where: Where, { first, more }: Room): number {
  const last = (first + more) * PAGE
  return {
    [Where.LOW]: LOW,
    [Where.LAST_PAGE]: last,
    [Where.BEHIND]: last + PAGE,
    [Where.FAR]: 0xfff00000,
  }[where]
}
/** The addresses of a call are so far apart. */
const STEP = 1024
const AND = 0x71
/** What of an answer the status of a program can say. A program that was ended has a larger one. */
const ANSWER = 0x7f

type Step = readonly [name: string, ...values: (number | bigint)[]]
/** They leave the descriptors of `Fd`. */
const DESCRIPTORS: readonly Step[] = [
  ["socketpair", 3, 1, 0, Low.RESULT],
  ["send", Fd.OTHER_END, Low.DATA, 4, 0, Low.RESULT],
  ["path_open", Fd.FOLDER, 0, Low.PATH, Name.OPENED.length, 0, RIGHTS, RIGHTS, 0, Low.RESULT],
  ["socket", 1, 1, 0, Low.RESULT],
  ["listen", Fd.LISTENER, 4],
  ["getsockname", Fd.LISTENER, Low.NAME, Low.NAME_LENGTH],
  ["socket", 1, 1, 0, Low.RESULT],
  ["connect", Fd.CONNECTED, Low.NAME, 7],
  ["epoll_create1", 0],
  ["timerfd_create", 1, 0],
  ["tty_openpt", 2, Low.RESULT],
  ["inotify_init1", 0],
]
/** With it the kernel sees how large the program is. */
const LOOK: Step = ["nprocessors", Low.RESULT]
const EXIT: Step = ["proc_exit"]
const HELPERS = DESCRIPTORS.concat([LOOK, EXIT])
const indexOf = (step: Step): number[] => call(HELPERS.indexOf(step))
const push = (value: number | bigint): number[] =>
  typeof value === "bigint" ? wide(value) : constant(value)
function run(step: Step): number[] {
  const [, ...values] = step
  return values.flatMap(push).concat(indexOf(step), DROP)
}
const grow = (pages: number): number[] => constant(pages).concat(Op.MEMORY_GROW, 0, DROP)

const lowOf = (argument: number): number => LOW + argument * STEP
/** Calls the import with the address of one argument there, and all others low. The program's status is the answer. */
function program(name: string, moved: number, where: Where, room: Room): Shape {
  const values = CALLS[name]!
  const to = placeOf(where, room) + moved * STEP
  const copy = constant(to).concat(constant(lowOf(moved)), constant(STEP), [
    Op.MISC,
    Misc.MEMORY_COPY,
    0,
    0,
  ])
  const pushed = values.flatMap((value, i) => {
    if (typeof value !== "object") return push(value)
    return constant(i === moved ? to : lowOf(i))
  })
  const low = values.flatMap((value, i) =>
    typeof value === "object" ? [{ at: lowOf(i), bytes: new Uint8Array(value.bytes) }] : [],
  )
  return {
    imports: HELPERS.map(([helper]) => IMPORTS.get(helper)!).concat(IMPORTS.get(name)!),
    ...room.shape,
    pages: room.first,
    functions: [
      {
        export: "_start",
        code: DESCRIPTORS.flatMap(run).concat(
          grow(room.more),
          run(LOOK),
          grow(1),
          where === Where.LAST_PAGE ? copy : [],
          pushed,
          call(HELPERS.length),
          constant(ANSWER),
          AND,
          indexOf(EXIT),
        ),
      },
    ],
    data: low.concat(
      { at: Low.DATA, bytes: new Uint8Array(text("data")) },
      { at: Low.NAME_LENGTH, bytes: new Uint8Array([32]) },
      { at: Low.PATH, bytes: new Uint8Array(text(Name.OPENED)) },
    ),
  }
}

/** So large a part of the calls has to go well with low addresses. */
const MOST = 0.8
const isPlace = (value: Argument): boolean => typeof value === "object"
const PLACES = [Where.LOW, Where.LAST_PAGE, Where.BEHIND, Where.FAR]
/** What the calls before may have changed or removed. */
const AFRESH = `
  echo data > ${Name.OPENED}; echo data > ${Name.FILE}
  [ -d ${Name.FOLDER} ] || mkdir ${Name.FOLDER}
  [ ! -e ${Name.NEW} ] && [ ! -L ${Name.NEW} ] || rm -r ${Name.NEW}
`
type Host = Awaited<ReturnType<typeof bootReleased>>
/** What the import answers for each of its addresses in each of the places. */
async function answers(
  host: Host,
  name: string,
  room: Room,
): Promise<{ at: string; said: number[] }[]> {
  const moved = CALLS[name]!.flatMap((value, i) => (isPlace(value) ? [i] : []))
  const programs = moved.flatMap((i) => PLACES.map((where) => program(name, i, where, room)))
  const { root } = await sceneOf(host)
  for (const [i, shape] of programs.entries()) root.put(`/work/program${i}`, build(shape), 0o755)
  const each = programs.map(
    (_, i) => `${AFRESH} work/program${i} < /dev/null > /dev/null 2>&1; echo $?`,
  )
  const { out, err } = await sh(host, each.join("\n"), { cwd: "/" })
  expect(err).toBe("")
  const said = out.trim().split("\n").map(Number)
  return moved.map((argument, i) => ({
    at: `${name}, argument ${argument}`,
    said: said.slice(i * PLACES.length, (i + 1) * PLACES.length),
  }))
}

/** Let the host and its shared memory go before the next case or file starts. */
async function checkAddresses(room: Room): Promise<RetentionProbe[]> {
  const probes: RetentionProbe[] = []
  const host = await bootReleased({
    checked: true,
    shareMemory: ({ memory }) => void probes.push(new RetentionProbe(memory)),
  })
  try {
    const { root } = await sceneOf(host)
    root.mkdir("/work")
    root.symlink("file", Name.LINK)
    const all: { at: string; said: number[] }[] = []
    for (const name of Object.keys(CALLS)) all.push(...(await answers(host, name, room)))
    const wrong = all.filter(({ said: [low, last, behind, far] }) => low !== last || behind !== far)
    expect(wrong).toEqual([])
    // A call that is refused for another reason may say nothing about its address.
    const goWell = all.filter(({ said: [low] }) => low === 0)
    expect(goWell.length).toBeGreaterThan(all.length * MOST)
    if (room.shape?.shared) expect(probes.length).toBeGreaterThan(0)
    probes.push(new RetentionProbe(host))
    return probes
  } finally {
    host.stop()
  }
}

testReleased("each import that takes an address has a call here", () => {
  const takesOne = Array.from(SHAPES).flatMap(([key, { parts }]) =>
    parts.some(({ kind }) => kind !== Kind.I32 && kind !== Kind.I64) ? [key.split(".")[1]!] : [],
  )
  const known = Object.keys(CALLS).concat(LEFT_OUT)
  expect(takesOne.filter((name) => !known.includes(name))).toEqual([])
})
testReleased.each([
  ["its own memory", USUAL],
  ["a shared memory above 2 GiB", LARGE],
])(
  "each address may be in the page that the program got last, and none behind it, in %s",
  async (_, room) => {
    const stopped = await checkAddresses(room)
    expect(await holderAmong(stopped)).toBeUndefined()
  },
  600_000,
)
