/** Compiles C programs for the kernels, and the same ones for Linux. */
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { availableParallelism } from "node:os"
import { basename, dirname, join } from "node:path"
import {
  readWasiLibcPin,
  resolveWasiSdk,
  type WasiTarget,
} from "../../../../../tools/wasi-libc-install.ts"
import { InterruptProfile } from "../../../core/interrupt-profile.ts"
import { loadWafflify } from "../../../interrupt/wafflify-prepare.ts"
import { developmentSysroot, pinnedFixtureSysroot } from "../../../scripts/fixture-sysroot.ts"
import { buildLibrary, libraryName, linked, wantedBy } from "./linked-guests.ts"
import { buildMember, isMember } from "./member-guests.ts"
import { fetchedSource, PACKAGE, type Remote } from "./places.ts"

/** A C program for a test. */
export interface Guest {
  /** No two in one run have the same. */
  readonly name: string
  /** Where it is installed. `/usr/bin/NAME` when nothing is said. */
  readonly path?: string
  /** A file, or one from another project. */
  readonly source: string | Remote
  /** More files that belong to it. */
  readonly support?: readonly string[]
  /** Libraries that are joined to it when it is loaded. */
  readonly libraries?: readonly string[]
  readonly flags?: readonly string[]
  /** When its source includes the headers for threads and yet has none, or the other way round. */
  readonly isThreaded?: boolean
  /** Another sysroot than the pinned one, for a program without threads. */
  readonly sysroot?: string | undefined
  /** Nobody has prepared it for the kernel, as when a user brings it. */
  readonly isUnprepared?: boolean
  /** The page gets it as `/NAME.wasm`, and it isn't among the installed programs. */
  readonly isApart?: boolean
}
/** One that is called like its file. */
export const guestOf = (source: string): Guest => ({ name: basename(source, ".c"), source })
export const pathOf = ({ name, path = `/usr/bin/${name}` }: Guest): string => path

const PLAIN = "wasm32-wasip1"
const THREADS = "wasm32-wasip1-threads"
/** The browser sets memory of threads aside at the start, and other memory only when it is used. */
const MOST_MEMORY = { [PLAIN]: 2_147_483_648, [THREADS]: 268_435_456 } as const
const STACK = ["-Wl,-z,stack-size=1048576", "-Wl,--stack-first"]
/** What a program needs beside the usual, by what is in its source. */
interface Need {
  readonly when: RegExp
  readonly flags: readonly string[]
  /** Files of our C library. */
  readonly objects?: readonly string[]
}
const NEEDS: readonly Need[] = [
  { when: /./, flags: [], objects: ["waffle-process.o", "waffle-sockets.o", "waffle-locks.o"] },
  {
    when: /\bfork\s*\(/,
    flags: ["-D_WAFFLE_CONTINUATION_FORK"],
    objects: ["waffle-continuation-fork.o"],
  },
  { when: /<signal\.h>|\bfork\s*\(/, flags: ["-D_WASI_EMULATED_SIGNAL", "-lwasi-emulated-signal"] },
  {
    when: /<sys\/times\.h>|\bclock\s*\(/,
    flags: ["-D_WASI_EMULATED_PROCESS_CLOCKS", "-lwasi-emulated-process-clocks"],
  },
  { when: /<sys\/mman\.h>/, flags: ["-D_WASI_EMULATED_MMAN", "-lwasi-emulated-mman"] },
  {
    when: /<setjmp\.h>/,
    flags: "-mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false -lsetjmp".split(" "),
  },
]
/** Whether the source of a program says that it uses threads. */
export const isThreaded = (text: string): boolean =>
  /<pthread\.h>|<threads\.h>|<semaphore\.h>/.test(text)

export interface Built {
  readonly guest: Guest
  readonly receipt: unknown
}

/** Compiles each of them to `out/NAME.wasm`. */
export async function buildForKernels(guests: readonly Guest[], out: string): Promise<Built[]> {
  if (guests.length === 0) return []
  const { sdk } = resolveWasiSdk(readWasiLibcPin(PACKAGE))
  const prepare = await loadWafflify(
    Bun.pathToFileURL(join(PACKAGE, "interrupt/wafflify-prepare.wasm")),
  )
  const sysroots = new Map<WasiTarget, Promise<string>>()
  const sysrootFor = (target: WasiTarget): Promise<string> => {
    const known = sysroots.get(target) ?? findSysroot(target)
    sysroots.set(target, known)
    return known
  }
  return onAll(guests, async (guest) => {
    const source = await placeOf(guest)
    const text = await Bun.file(source).text()
    if (isMember(text)) {
      const clang = [join(sdk, "bin/clang"), `--target=${PLAIN}`]
      await buildMember(source, clang, join(out, `${guest.name}.wasm`), compile)
      return { guest, receipt: undefined }
    }
    const target = (guest.isThreaded ?? isThreaded(text)) ? THREADS : PLAIN
    const isOther = guest.sysroot !== undefined && target === PLAIN
    const sysroot = isOther ? join(guest.sysroot, target) : await sysrootFor(target)
    const needs = NEEDS.filter(({ when }) => when.test(text))
    const objects = needs
      .flatMap((need) => need.objects ?? [])
      .map((name) => join(sysroot, "lib", target, name))
      .filter((path) => existsSync(path))
    const raw = join(out, `${guest.name}.raw`)
    const command = [join(sdk, "bin/clang"), `--target=${target}`, `--sysroot=${sysroot}`]
    const libraries = await Promise.all(
      (guest.libraries ?? []).map((library) => buildLibrary(library, command, out, compile)),
    )
    await compile(
      command.concat(
        ["--no-wasm-opt", "-O2", `-Wl,--max-memory=${MOST_MEMORY[target]}`],
        STACK,
        [source],
        guest.support ?? [],
        target === THREADS ? ["-pthread", "-Wl,--import-memory", "-Wl,--shared-memory"] : [],
        objects,
        needs.flatMap(({ flags }) => flags),
        libraries.length > 0 ? wantedBy(libraries) : [],
        guest.flags ?? [],
        ["-o", raw],
      ),
    )
    const made = await Bun.file(raw).bytes()
    const profile = target === THREADS ? InterruptProfile.Supervised : InterruptProfile.Ordinary
    const { bytes, receipt } = guest.isUnprepared
      ? { bytes: made, receipt: undefined }
      : await prepare(made, profile)
    const file = join(out, `${guest.name}.wasm`)
    if (libraries.length > 0) {
      await Bun.write(file, linked(bytes, libraries))
      return { guest, receipt: undefined }
    }
    await Bun.write(file, bytes)
    return { guest, receipt }
  })
}

/** Compiles each of them with the C compiler of this computer, to its path below `out`. */
export async function buildForLinux(guests: readonly Guest[], out: string): Promise<void> {
  await onAll(guests, async (guest) => {
    const files = [await placeOf(guest)].concat(guest.support ?? [])
    const command = ["cc", "-O2", "-D_GNU_SOURCE", "-pthread"]
    const to = join(out, pathOf(guest))
    await mkdir(dirname(to), { recursive: true })
    const libraries = guest.libraries ?? []
    const shared = libraries.map((library) => join(dirname(to), `${libraryName(library)}.so`))
    await Promise.all(
      libraries.map((library, at) =>
        compile(command.concat("-fPIC", "-shared", library, "-o", shared[at]!)),
      ),
    )
    // The program needs none of their names itself, and they need some of its.
    const joins = ["-Wl,--no-as-needed", "-rdynamic", "-Wl,-rpath,$ORIGIN"]
    const more =
      shared.length > 0
        ? joins.concat(
            shared.map((path) => `-l:${basename(path)}`),
            `-L${dirname(to)}`,
          )
        : []
    await compile(command.concat(files, ["-lm"], more, ["-o", to]))
  })
}

const placeOf = async ({ source }: Guest): Promise<string> =>
  typeof source === "string" ? source : fetchedSource(source)
async function findSysroot(target: WasiTarget): Promise<string> {
  return (developmentSysroot(target) ?? (await pinnedFixtureSysroot(target, undefined))).path
}
async function compile(command: readonly string[]): Promise<void> {
  const child = Bun.spawn(Array.from(command), { stdout: "ignore", stderr: "pipe" })
  const errors = await new Response(child.stderr).text()
  if ((await child.exited) !== 0) throw new Error(`${command.join(" ")}\n${errors}`)
}
async function onAll<T, R>(all: readonly T[], work: (one: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  const queue = all.entries()
  await Promise.all(
    Array.from({ length: Math.min(8, availableParallelism()) }, async () => {
      for (const [at, one] of queue) results[at] = await work(one)
    }),
  )
  return results
}
