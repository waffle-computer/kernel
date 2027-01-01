/** Compiles C programs for the kernels, and the same ones for Linux. */
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { availableParallelism } from "node:os"
import { basename, dirname, join } from "node:path"
import { STACK_COMPILE_FLAGS } from "../../../../../tools/program-build-tools.ts"
import {
  readWasiLibcPin,
  resolveWasiSdk,
  type WasiTarget,
} from "../../../../../tools/wasi-libc-install.ts"
import { InterruptProfile } from "../../../core/interrupt-profile.ts"
import { loadWafflify } from "../../../interrupt/wafflify-prepare.ts"
import { developmentSysroot, pinnedFixtureSysroot } from "../../../scripts/fixture-sysroot.ts"
import { buildLibrary, libraryName, linked, wantedBy } from "./linked-guests.ts"
import { fetchedSource, PACKAGE, type Remote } from "./places.ts"
import { ran } from "./ran.ts"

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
  /** Libraries that become one module with it. */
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
const STACK_BYTES = 1 << 20
const STACK = [`-Wl,-z,stack-size=${STACK_BYTES}`, "-Wl,--stack-first"]
// Leave the note table and 33 scratch areas between the stack and static data.
const MAPPED_STACK = STACK.concat(`-Wl,--global-base=${4 << 20}`)
const SHARED = ["-Wl,--import-memory", "-Wl,--shared-memory"]
const PTHREAD = ["-pthread"].concat(SHARED)
const SHARED_SINGLE = ["-matomics", "-mbulk-memory"].concat(SHARED)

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
    when: /\bv?fork\s*\(/,
    flags: ["-D_WAFFLE_CONTINUATION_FORK"],
    objects: ["waffle-continuation-fork.o"],
  },
  {
    when: /<signal\.h>|\bv?fork\s*\(/,
    flags: ["-D_WASI_EMULATED_SIGNAL", "-lwasi-emulated-signal"],
  },
  {
    when: /<sys\/times\.h>|\b(?:clock|getrusage)\s*\(/,
    flags: ["-D_WASI_EMULATED_PROCESS_CLOCKS", "-lwasi-emulated-process-clocks"],
  },
  { when: /<sys\/mman\.h>/, flags: ["-D_WASI_EMULATED_MMAN", "-lwasi-emulated-mman"] },
  {
    when: /<setjmp\.h>/,
    flags: "-mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false -lsetjmp".split(" "),
  },
  // With threads it gets more than others only when it begins with more.
  {
    when: /\bLARGE_THREADS_MEMORY\b/,
    flags: ["-Wl,--initial-memory=1073741824", "-Wl,--max-memory=4026531840"],
  },
  // The others are compiled without them, as by somebody who doesn't know them.
  { when: /\bSTACK_COMPILE_FLAGS\b/, flags: STACK_COMPILE_FLAGS },
]
/** Whether the source of a program says that it uses threads. */
export const isThreaded = (text: string): boolean =>
  /<pthread\.h>|<threads\.h>|<semaphore\.h>/.test(text)

/** Whether it asks the kernel for everything itself, as an engine does whose own modules nobody prepares. */
const isEngine = (text: string): boolean => text.includes('#include "asks.h"')
/** Whether it is built as somebody does who has only the WASI SDK, with that one's C library. */
const SDK_SYSROOT = "share/wasi-sysroot"
const isOfSdk = (text: string): boolean => /^#define OTHER_LIBRARY$/m.test(text)

export interface Built {
  readonly guest: Guest
  readonly receipt: unknown
}

/** Compiles each of them to `out/NAME.wasm`. */
export async function buildForKernels(guests: readonly Guest[], out: string): Promise<Built[]> {
  if (guests.length === 0) return []
  const { sdk } = resolveWasiSdk(readWasiLibcPin(PACKAGE))
  const driver = Bun.pathToFileURL(join(PACKAGE, "interrupt/wafflify-prepare.wasm"))
  let plain: ReturnType<typeof loadWafflify> | undefined
  let noted: ReturnType<typeof loadWafflify> | undefined
  const sysroots = new Map<WasiTarget, Promise<string>>()
  const sysrootFor = (target: WasiTarget): Promise<string> => {
    const known = sysroots.get(target) ?? findSysroot(target)
    sysroots.set(target, known)
    return known
  }
  const libraryFor = async ({ sysroot }: Guest, target: WasiTarget): Promise<string> =>
    sysroot !== undefined && target === PLAIN ? join(sysroot, target) : sysrootFor(target)
  return onAll(guests, async (guest) => {
    const source = await placeOf(guest)
    const text = await Bun.file(source).text()
    // Only the threads sysroot can link shared memory, even without a pthread entry.
    const mappings = /^#define\s+WAFFLE_SHARED_MAPPINGS\b/m.test(text)
    const threads = guest.isThreaded ?? isThreaded(text)
    const target = threads || mappings ? THREADS : PLAIN
    const ofSdk = isOfSdk(text)
    const sysroot = ofSdk ? join(sdk, SDK_SYSROOT) : await libraryFor(guest, target)
    const needs = NEEDS.filter(({ when }) => when.test(text))
    const objects = needs
      .flatMap((need) => need.objects ?? [])
      .map((name) => join(sysroot, "lib", target, name))
      .filter((path) => existsSync(path))
    const raw = join(out, `${guest.name}.raw`)
    const command = [join(sdk, "bin/clang"), `--target=${target}`, `--sysroot=${sysroot}`]
    const libraries = await Promise.all(
      (guest.libraries ?? []).map((library) => buildLibrary(library, command, out)),
    )
    await ran(
      command.concat(
        ["--no-wasm-opt", "-O2", `-Wl,--max-memory=${MOST_MEMORY[target]}`],
        mappings ? MAPPED_STACK : STACK,
        [source],
        guest.support ?? [],
        threads ? PTHREAD : [],
        mappings && !threads ? SHARED_SINGLE : [],
        objects,
        needs.flatMap(({ flags }) => flags),
        libraries.length > 0 ? wantedBy(libraries) : [],
        guest.flags ?? [],
        ["-o", raw],
      ),
    )
    const core = await Bun.file(raw).bytes()
    const made = libraries.length > 0 ? await linked(core, libraries) : core
    const output = join(out, `${guest.name}.wasm`)
    if (guest.isUnprepared ?? (ofSdk || isEngine(text))) {
      await Bun.write(output, made)
      return { guest, receipt: undefined }
    }
    const profile = target === THREADS ? InterruptProfile.Supervised : InterruptProfile.Ordinary
    const prepare = mappings
      ? (noted ??= loadWafflify(driver, STACK_BYTES))
      : (plain ??= loadWafflify(driver))
    const { bytes, receipt } = (await prepare)(made, profile)
    await Bun.write(output, bytes)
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
        ran(command.concat("-fPIC", "-shared", library, "-o", shared[at]!)),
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
    await ran(command.concat(files, ["-lm"], more, ["-o", to]))
  })
}

const placeOf = async ({ source }: Guest): Promise<string> =>
  typeof source === "string" ? source : fetchedSource(source)
async function findSysroot(target: WasiTarget): Promise<string> {
  return (developmentSysroot(target) ?? (await pinnedFixtureSysroot(target, undefined))).path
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
