/** The C programs that the kernel's own suites use. */
import { join } from "node:path"
import { type Guest, guestOf } from "./guests.ts"
import { newLibrary } from "./places.ts"

const SOURCES = join(import.meta.dir, "../guests")
const from = (folder: string, name: string): Guest => guestOf(join(SOURCES, folder, `${name}.c`))
const TERMINALS = join(SOURCES, "terminals")
const RAW = "https://raw.githubusercontent.com"

const GUESTS: readonly Guest[] = ["files", "proc", "memory", "execs", "vforks", "core"]
  .map((name) => from("combined", name))
  .concat(
    from("home", "guest"),
    ["file", "many", "names", "net", "outside", "term", "wait", "watch"].map((name) =>
      from("terminals", name),
    ),
    { ...from("terminals", "writers"), isThreaded: false },
    { name: "writers-threaded", source: join(TERMINALS, "writers.c"), isThreaded: true },
    ["threads", "jsguest", "jsnamed", "costs"].map((name) => from("threads", name)),
    // The same program under a name that runs behind a lane.
    { name: "costs-lane", source: join(SOURCES, "threads/costs.c") },
    from("forks", "forker"),
    from("clocks", "clock"),
    // The kernel knows a program by its bytes, so this one must have others to run elsewhere.
    { name: "clock-lane", source: join(SOURCES, "clocks/clock.c"), flags: ["-DBEHIND_LANE"] },
    ["late", "held"].map((name) => from("late", name)),
    from("faults", "faults"),
    { ...from("faults", "plain"), isUnprepared: true },
    // A small editor and a pager, as their authors wrote them.
    {
      name: "kilo",
      source: {
        url: `${RAW}/antirez/kilo/323d93b29bd89a2cb446de90c4ed4fea1764176e/kilo.c`,
        sha256: "4a44dd0e41670a9e49ecccb338ee199334f0dd472fc7f86467569cf99c391abe",
      },
    },
    {
      name: "more",
      source: {
        url: `${RAW}/landley/toybox/6a0c0ef5eeb2c43e4feef9781398c1718b8bddcb/toys/pending/more.c`,
        sha256: "07d416c4c093b6ab20894b7ae9f0ce3b19c41af81d55f2c6f460467148f28060",
      },
      flags: [`-I${TERMINALS}`, "-D_WASI_EMULATED_SIGNAL", "-lwasi-emulated-signal"],
    },
  )
const byName = new Map(GUESTS.map((guest) => [guest.name, guest]))

export const kernelGuests = (...names: readonly string[]): readonly Guest[] =>
  names.map((name) => ({ ...byName.get(name)!, sysroot: newLibrary()?.sysroot }))
/** For a page that asks for each of them itself. */
export const guestsApart = (...names: readonly string[]): readonly Guest[] =>
  kernelGuests(...names).map((guest) => ({ ...guest, isApart: true }))
/** What the scripts about files, processes and `/proc` use. */
export const USUAL = ["guest", "files", "proc", "memory", "execs", "vforks", "core"] as const
