/** The C programs that the kernel's own suites use. */
import { join } from "node:path"
import { type Guest, guestOf } from "./guests.ts"
import { newLibrary } from "./places.ts"
import { PINNED_SOURCES } from "./sources.ts"

const SOURCES = join(import.meta.dir, "../guests")
const from = (folder: string, name: string): Guest => guestOf(join(SOURCES, folder, `${name}.c`))
const TERMINALS = join(SOURCES, "terminals")

/** It fills all that it may have. */
const HEAP = ["-Wl,--max-memory=268435456"]

const GUESTS: readonly Guest[] = ["files", "proc", "memory", "execs", "vforks", "core"]
  .map((name) => from("combined", name))
  .concat(
    from("home", "guest"),
    ["file-locks", "many", "names", "net", "outside", "term", "wait", "watch"].map((name) =>
      from("terminals", name),
    ),
    { ...from("terminals", "writers"), isThreaded: false },
    { name: "writers-threaded", source: join(TERMINALS, "writers.c"), isThreaded: true },
    ["threads", "jsguest", "jsnamed", "costs"].map((name) => from("threads", name)),
    // The same program under a name that runs behind a lane.
    { name: "costs-lane", source: join(SOURCES, "threads/costs.c") },
    { ...from("threads", "heap"), flags: HEAP },
    {
      name: "heap-lane",
      source: join(SOURCES, "threads/heap.c"),
      flags: HEAP.concat("-DBEHIND_LANE"),
    },
    from("forks", "forker"),
    from("clocks", "clock"),
    { name: "clock-lane", source: join(SOURCES, "clocks/clock.c") },
    ["late", "held"].map((name) => from("late", name)),
    from("faults", "faults"),
    from("memory", "maps"),
    { ...from("faults", "plain"), isUnprepared: true },
    // A small editor and a pager, as their authors wrote them.
    {
      name: "kilo",
      source: PINNED_SOURCES.kilo,
    },
    {
      name: "more",
      source: PINNED_SOURCES.more,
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
