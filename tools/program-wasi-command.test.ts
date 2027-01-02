import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { before, test } from "node:test"
import { Ask, ASK } from "../packages/waffle/kernel/worker/first-memory.ts"
import * as wasmFormat from "../packages/waffle/memory/wasm-format.ts"
import { AskPlace, ASK_TABLE } from "./program-wasi-ask.ts"
import {
  createWafflifyPreparation,
  loadProgramPacking,
  loadWafflifyPreparation,
  stageProgram,
  stagedProgramFiles,
  validatePreparedProgram,
  waffleLibcProfileImports,
  wasiBuildConfiguration,
  wasiSysrootCommand,
} from "./program-build-tools.ts"
import { namedWasiFixture } from "./program-symbols-fixture.ts"
import { preparedFixture } from "./program-derivation-fixture.ts"
import { loadStockLocks } from "./program-wasi-locks.ts"
import { wasmFunctionImports } from "./wasm-function-imports.ts"
import { ENOTSUP } from "../packages/waffle/core/control/errno.ts"
import { RuntimeSignalMode } from "../packages/waffle/core/control/signal-restart.ts"
import { Signal } from "../packages/waffle/proc/types.ts"
import {
  commandProcessImports,
  commandSignalImports,
  ENOSYS,
  memoryForProgram,
  runWasiCommand,
  stockRuntimeFs,
  stockRuntimeNet,
} from "./program-wasi-command.ts"
import { StockPaths } from "./program-wasi-paths.ts"

const repoRoot = resolve(import.meta.dirname, "..")
const recipe = { root: repoRoot, waffle: resolve(repoRoot, "packages/waffle") }
const RUNTIME_PROC = "runtime_proc"
const RUNTIME_NET = "runtime_net"
const RUNTIME_FS = "runtime_fs"
const harness = resolve(import.meta.dirname, "program-wasi-command.ts")
// libc.a's alarm, setitimer and timer_* import these; no host timer can deliver their signal.
const TIMER_IMPORTS = [
  "itimer_get",
  "itimer_set",
  "timer_create",
  "timer_settime",
  "timer_gettime",
  "timer_getoverrun",
  "timer_delete",
]

// A development sysroot needs no installation, so it does not create the scratch parent.
before(() => {
  mkdirSync(resolve(repoRoot, ".build"), { recursive: true })
})

test("the command harness answers every kernel import libc.a and waffle-process.o can link", () => {
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-imports-"))
  try {
    const main = resolve(scratch, "main.c")
    const output = resolve(scratch, "all.wasm")
    writeFileSync(main, "int main(void) { return 0; }\n")
    // Link separately: libc.a includes alternative stock definitions of dup and pipe.
    const archive = resolve(config.sysroot, "lib", config.target, "libc.a")
    const importsWith = (objects: readonly string[]) => {
      execFileSync(
        config.linker,
        [
          `--target=${config.target}`,
          `--sysroot=${config.sysroot}`,
          "-Wl,--no-gc-sections",
          main,
        ].concat(objects, "-o", output),
      )
      return WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(output)))
    }
    const profile = importsWith([config.processObject])
    const linked = profile.concat(
      importsWith(["-Wl,--whole-archive", archive, "-Wl,--no-whole-archive"]),
    )
    const importsOf = (module: string) =>
      Array.from(
        new Set(linked.filter((entry) => entry.module === module).map((entry) => entry.name)),
      )
    const imports = importsOf(RUNTIME_PROC)
    assert.ok(imports.length > 0, "expected libc.a to link runtime_proc imports")
    const memory = () => new WebAssembly.Memory({ initial: 1 })
    const answered = commandProcessImports(memory)
    assert.equal(answered.children_cpu_time(), ENOSYS)
    assert.deepEqual(
      imports.filter((name) => !Object.hasOwn(answered, name)),
      [],
      "runtime_proc imports a command can link but the harness does not answer",
    )
    const filesystem = stockRuntimeFs(
      new StockPaths(() => assert.fail("no Preview 1 call while listing imports"), memory),
    )
    assert.deepEqual(
      importsOf(RUNTIME_FS).filter((name) => !Object.hasOwn(filesystem, name)),
      [],
      "runtime_fs imports a command can link but the harness does not answer",
    )
    assert.equal(filesystem.inotify_init1(), -ENOSYS)
    assert.equal(filesystem.inotify_add_watch(), -ENOSYS)
    assert.equal(filesystem.inotify_rm_watch(), -ENOSYS)
    assert.deepEqual(
      profile
        .filter(({ module, name }) => module === RUNTIME_FS && !waffleLibcProfileImports.has(name))
        .map(({ name }) => name),
      [],
      "runtime_fs imports of Waffle's libc profile that the check of stock programs does not know",
    )
    const timers = imports.filter((name) => TIMER_IMPORTS.includes(name))
    assert.deepEqual(timers.toSorted(), TIMER_IMPORTS.toSorted(), "libc.a's timer imports")
    for (const name of timers) {
      const stub = Reflect.get(answered, name) as () => number
      assert.equal(
        stub(),
        -ENOSYS,
        `${name} must report ENOSYS so libc never thinks a timer is armed`,
      )
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("the command harness answers every runtime_net import of waffle-sockets.o with ENOSYS", () => {
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  const config = wasiBuildConfiguration(recipe, { profile: true, sockets: true })
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-net-imports-"))
  try {
    const main = resolve(scratch, "main.c")
    const output = resolve(scratch, "net.wasm")
    writeFileSync(main, "int main(void) { return 0; }\n")
    // Without --gc-sections the whole object stays, with every import it can link.
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      "-Wl,--no-gc-sections",
      main,
      config.processObject,
      config.socketsObject,
      "-o",
      output,
    ])
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(output)))
      .filter((entry) => entry.module === RUNTIME_NET)
      .map((entry) => entry.name)
    assert.ok(imports.length > 0, "expected waffle-sockets.o to link runtime_net imports")
    assert.deepEqual(
      imports.filter((name) => !Object.hasOwn(stockRuntimeNet, name)),
      [],
      "runtime_net imports a command can link but the harness does not answer",
    )
    // runtime_net reports a positive WASI errno, unlike runtime_proc's negative one.
    for (const name of imports) assert.equal(Reflect.get(stockRuntimeNet, name)(), ENOSYS, name)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("the command harness serves the profile's opens and truncates through Preview 1", () => {
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-fs-"))
  try {
    const main = resolve(scratch, "main.c")
    const all = resolve(scratch, "all.wasm")
    const program = resolve(scratch, "fs.wasm")
    // Each step returns its own status, so a failure names the call that broke.
    writeFileSync(
      main,
      `#include <fcntl.h>
#include <string.h>
#include <unistd.h>
int main(void) {
  int fd = open("/work/f", O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (fd < 0) return 10;
  if (write(fd, "hello", 5) != 5) return 11;
  if (close(fd) != 0) return 12;
  if (truncate("/work/f", 2) != 0) return 13;
  fd = open("/work/f", O_RDWR | O_APPEND);
  if (fd < 0) return 14;
  if (write(fd, "!", 1) != 1) return 15;
  return close(fd) == 0 ? 0 : 16;
}
`,
    )
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      "-Wl,--no-gc-sections",
      main,
      config.processObject,
      "-o",
      all,
    ])
    // Without --gc-sections the profile object keeps every runtime_fs import it can link.
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(all)))
      .filter((entry) => entry.module === RUNTIME_FS)
      .map((entry) => entry.name)
    const answered = stockRuntimeFs(
      new StockPaths(
        () => assert.fail("no Preview 1 call while listing imports"),
        () => new WebAssembly.Memory({ initial: 1 }),
      ),
    )
    assert.ok(imports.includes("path_truncate"), "expected the profile to link path_truncate")
    assert.deepEqual(
      imports.filter((name) => !Object.hasOwn(answered, name)),
      [],
      "runtime_fs imports a command can link but the harness does not answer",
    )
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      main,
      config.processObject,
      "-o",
      program,
    ])
    // Family packages ship prepared programs, whose interrupt checkpoints import
    // runtime_proc.__waffle_fatal; the harness runs both forms.
    const prepared = resolve(scratch, "fs-prepared.wasm")
    const { bytes } = preparedFixture(readFileSync(program))
    assert.ok(
      wasmFunctionImports(bytes, wasmFormat).some(
        (entry) => entry.module === RUNTIME_PROC && entry.name === wasmFormat.WASM_FATAL_IMPORT,
      ),
      "expected the prepared program to import the interrupt checkpoint",
    )
    writeFileSync(prepared, bytes)
    for (const guest of [program, prepared]) {
      const work = resolve(scratch, `work-${basename(guest, ".wasm")}`)
      mkdirSync(work)
      // The harness runs on Node's WASI, which Bun's test runner does not provide.
      execFileSync("node", [
        "--disable-warning=ExperimentalWarning",
        harness,
        "--cwd",
        "/work",
        "--dir",
        `/work=${work}`,
        "--",
        guest,
      ])
      assert.equal(readFileSync(resolve(work, "f"), "utf8"), "he!", guest)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("the command harness runs a packed program that needs more memory and works for long", async () => {
  assert.deepEqual([ASK_TABLE, AskPlace.PAUSE, AskPlace.GROW], [ASK, Ask.PAUSE, Ask.GROW])
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-ask-"))
  try {
    const main = resolve(scratch, "main.c")
    const program = resolve(scratch, "growing.wasm")
    writeFileSync(
      main,
      `#include <stdlib.h>
#include <string.h>
int main(void) {
  const size_t size = 32 << 20;
  unsigned char *all = malloc(size);
  if (!all) return 10;
  for (int turn = 0; turn < 64; turn++) memset(all, turn, size);
  return all[size - 1] == 63 ? 0 : 11;
}
`,
    )
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      "-Wl,--max-memory=268435456",
      "-Wl,--strip-all",
      main,
      config.processObject,
      "-o",
      program,
    ])
    const [prepare, packing] = await Promise.all([loadWafflifyPreparation(), loadProgramPacking()])
    const packed = packing(prepare, { id: "growing" }).prepare(readFileSync(program))
    writeFileSync(program, packed.bytes)
    execFileSync("node", ["--disable-warning=ExperimentalWarning", harness, "--", program])
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("only a packed program gets a memory, with its own size and maximum", async () => {
  const [PAGES, MOST, PAGE] = [2, 40, 65_536]
  const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
  const name = (text: string): number[] => [text.length].concat(Array.from(Buffer.from(text)))
  // One function, `_start`, that does nothing, and `memory`, which is defined or imported as `env.memory`.
  const program = (imports: number[], memories: number[]): Uint8Array =>
    Uint8Array.from(
      HEADER.concat(
        [0x01, 0x04, 0x01, 0x60, 0x00, 0x00],
        imports,
        [0x03, 0x02, 0x01, 0x00],
        memories,
        [0x07, 0x13, 0x02].concat(name("_start"), 0x00, 0x00, name("memory"), 0x02, 0x00),
        [0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b],
      ),
    )
  const importing = (limits: number): Uint8Array =>
    program([0x02, 0x10, 0x01].concat(name("env"), name("memory"), 0x02, limits, PAGES, MOST), [])
  const own = program([], [0x05, 0x04, 0x01, 0x01, PAGES, MOST])
  const [unshared, shared] = [importing(0x01), importing(0x03)]
  for (const bytes of [own, unshared, shared]) {
    assert.ok(WebAssembly.validate(bytes))
    assert.equal(memoryForProgram(bytes), undefined)
  }
  // The kernel refuses it too, so a build must not run it.
  const options = { args: [], env: {}, preopens: {}, locks: await loadStockLocks() }
  assert.throws(() => runWasiCommand(unshared, options), {
    message: "imported env.memory must be shared with a maximum",
  })
  const [prepare, packing] = await Promise.all([loadWafflifyPreparation(), loadProgramPacking()])
  const packed = (bytes: Uint8Array) => packing(prepare, { id: "small" }).prepare(bytes).bytes
  // The kernel makes this one, for all threads.
  assert.equal(memoryForProgram(packed(shared)), undefined)
  const memory = memoryForProgram(packed(own))
  assert.ok(memory)
  assert.equal(memory.buffer.byteLength, PAGES * PAGE)
  assert.equal(memory.grow(MOST - PAGES), PAGES)
  assert.throws(() => memory.grow(1), RangeError)
})

// tools/fixtures/stock-locks.c built with gcc and run on Linux 7.2 prints these lines.
const LINUX_LOCK_LINES = [
  "flock a ex ok",
  "flock b ex nb Resource temporarily unavailable",
  "flock a sh ok",
  "flock b sh nb ok",
  "flock b un ok",
  "flock a sh|ex Invalid argument",
  "flock b ex nb after a closes ok",
  "setlk b write 10+5 ok",
  "setlk b write 0+0 ok",
  "ofd getlk r read write 0+0",
  "ofd setlk r read Resource temporarily unavailable",
  "setlk r write Bad file descriptor",
  "setlk b write -1+0 Invalid argument",
  "setlk r write -1+0 Invalid argument",
  "ofd getlk r read after another close none",
  "ofd setlk r read after another close ok",
  "ofd unlock r ok",
  "setlk r unlock ok",
  "ofd setlk moved write 100+1 ok",
  "move moved to b ok",
  "ofd getlk r write after the move write 100+1",
  "ofd getlk r write after last close none",
]

test("the command harness serves waffle-locks.o's flock and fcntl locks as Linux does", () => {
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const locksObject = resolve(config.sysroot, "lib", config.target, "waffle-locks.o")
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-locks-"))
  try {
    const program = resolve(scratch, "locks.wasm")
    execFileSync(config.linker, [
      `--target=${config.target}`,
      `--sysroot=${config.sysroot}`,
      resolve(import.meta.dirname, "fixtures/stock-locks.c"),
      config.processObject,
      locksObject,
      "-o",
      program,
    ])
    // The program starts only if the harness answers both imports.
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(program)))
      .filter((entry) => entry.module === RUNTIME_FS)
      .map((entry) => entry.name)
    assert.ok(imports.includes("fd_flock") && imports.includes("fd_lock"), imports.join(" "))
    const work = resolve(scratch, "work")
    mkdirSync(work)
    const run = (extra: readonly string[]) =>
      execFileSync(
        "node",
        [
          "--disable-warning=ExperimentalWarning",
          harness,
          "--cwd",
          "/work",
          "--dir",
          `/work=${work}`,
          "--",
          program,
          "/work/lock",
        ].concat(extra),
        { encoding: "utf8" },
      )
        .trimEnd()
        .split("\n")
    assert.deepEqual(run([]), LINUX_LOCK_LINES)
    // Only this command holds locks, and it waits in the call: Linux would wait forever.
    const blocking = run(["wait"])
    assert.equal(blocking[2], "flock b ex Resource deadlock would occur")
    assert.equal(blocking[12], "ofd setlkw r read Resource deadlock would occur")
    assert.deepEqual(blocking.toSpliced(12, 1).toSpliced(2, 1), LINUX_LOCK_LINES)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

// Each line is a call that stops the process on Linux, then one that shows what it left behind.
const STOP_PROGRAM = `#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
static volatile sig_atomic_t handled;
static void on_signal(int sig) { handled = sig; }
static void report(const char *call, int result) {
  printf("%s: %s\\n", call, result == 0 ? "ok" : strerror(errno));
}
int main(void) {
  sigset_t stops, pending, none, mask;
  sigemptyset(&none);
  sigemptyset(&stops);
  sigaddset(&stops, SIGTSTP);
  report("raise SIGSTOP", raise(SIGSTOP));
  report("raise SIGTSTP", raise(SIGTSTP));
  sigprocmask(SIG_BLOCK, &stops, 0);
  report("raise blocked SIGTSTP", raise(SIGTSTP));
  report("unblock SIGTSTP", sigprocmask(SIG_UNBLOCK, &stops, 0));
  sigprocmask(SIG_BLOCK, 0, &mask);
  sigpending(&pending);
  printf("blocked %d pending %d\\n", sigismember(&mask, SIGTSTP), sigismember(&pending, SIGTSTP));
  sigprocmask(SIG_BLOCK, &stops, 0);
  raise(SIGTSTP);
  sigsuspend(&none);
  printf("sigsuspend: %s\\n", strerror(errno));
  sigprocmask(SIG_BLOCK, 0, &mask);
  printf("blocked %d\\n", sigismember(&mask, SIGTSTP));
  signal(SIGTSTP, on_signal);
  raise(SIGTSTP);
  sigprocmask(SIG_UNBLOCK, &stops, 0);
  printf("handled %d\\n", handled == SIGTSTP);
  signal(SIGTSTP, SIG_IGN);
  report("raise ignored SIGTSTP", raise(SIGTSTP));
  return 0;
}
`

test("the command harness refuses a stop it cannot carry out instead of dropping it", () => {
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-stop-"))
  try {
    const source = resolve(scratch, "stop.c")
    const program = resolve(scratch, "stop.wasm")
    writeFileSync(source, STOP_PROGRAM)
    execFileSync(
      config.linker,
      [`--target=${config.target}`, `--sysroot=${config.sysroot}`, source].concat(
        config.cLinkFlags,
        "-o",
        program,
      ),
    )
    const output = execFileSync(
      "node",
      ["--disable-warning=ExperimentalWarning", harness, "--", program],
      { encoding: "utf8", timeout: 30_000 },
    )
    assert.deepEqual(output.trimEnd().split("\n"), [
      "raise SIGSTOP: Not supported",
      "raise SIGTSTP: Not supported",
      "raise blocked SIGTSTP: ok",
      "unblock SIGTSTP: Not supported",
      "blocked 0 pending 0",
      "sigsuspend: Not supported",
      "blocked 1",
      "handled 1",
      "raise ignored SIGTSTP: ok",
    ])
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("the command harness reports a stop that a disposition change makes due", () => {
  const signals = commandSignalImports(() => new WebAssembly.Memory({ initial: 1 }))
  const { HANDLE, RAISE, DEFAULT, QUERY } = RuntimeSignalMode
  // Without a dispatcher the handled signal stays pending, and the default action takes it.
  assert.equal(signals.signal(Signal.SIGTSTP, HANDLE), 0)
  assert.equal(signals.signal(Signal.SIGTSTP, RAISE), 0)
  assert.equal(signals.signal(Signal.SIGTSTP, DEFAULT), -ENOTSUP)
  assert.equal(signals.signal(Signal.SIGTSTP, QUERY), DEFAULT)
  assert.equal(signals.signal(Signal.SIGTSTP, DEFAULT), 0)
})

test("the stock process profile preserves descriptor errors and sleep fallback", () => {
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const scratch = mkdtempSync(resolve(repoRoot, ".build/stock-process-"))
  try {
    const path = resolve(scratch, "process.wasm")
    execFileSync(
      config.linker,
      [
        "--target=" + config.target,
        "--sysroot=" + config.sysroot,
        resolve(import.meta.dirname, "fixtures/stock-process.c"),
      ].concat(config.cLinkFlags, "-o", path),
    )
    execFileSync("node", [harness, "--", path], { timeout: 30000 })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("fixed realtime keeps nanosecond precision and requires a successful guest read", () => {
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  const config = wasiBuildConfiguration(recipe)
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-clock-"))
  try {
    const program = resolve(scratch, "clock.wasm")
    const source = resolve(scratch, "clock.c")
    writeFileSync(
      source,
      `#include <wasi/api.h>
#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) {
  __wasi_timestamp_t now;
  if (__wasi_clock_time_get(__WASI_CLOCKID_MONOTONIC, 1, &now)) return 1;
  if (argc != 1) return atoi(argv[1]);
  if (__wasi_clock_time_get(__WASI_CLOCKID_REALTIME, 1, &now)) return 2;
  printf("%llu\\n", (unsigned long long)now);
  return 0;
}`,
    )
    execFileSync(config.linker, [
      "--target=" + config.target,
      "--sysroot=" + config.sysroot,
      source,
      "-o",
      program,
    ])
    const run = (ns: string, ...args: string[]) =>
      spawnSync(
        "node",
        [
          "--disable-warning=ExperimentalWarning",
          harness,
          "--require-clock-read",
          "--clock-realtime-ns=" + ns,
          "--",
          program,
        ].concat(args),
        { encoding: "utf8" },
      )
    for (const ns of ["0", "1740092272123456789", "18446744073709551615"]) {
      const result = run(ns)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, ns + "\n")
    }
    const missed = run("0", "0")
    assert.equal(missed.status, 1)
    assert.match(missed.stderr, /did not read the realtime clock/)
    assert.equal(run("0", "17").status, 17)
    for (const ns of ["", "-1", "3.14", "18446744073709551616"])
      assert.match(run(ns).stderr, /unsigned 64-bit nanoseconds/)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test("JSON staging replaces both TypeScript references and retains validated symbols", () => {
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-json-"))
  try {
    const input = resolve(scratch, "named.wasm")
    const out = resolve(scratch, "dist")
    mkdirSync(out)
    const destination = resolve(out, "guest.wasm")
    writeFileSync(input, namedWasiFixture(["guest"]))
    const prepare = createWafflifyPreparation((bytes) => {
      const product = preparedFixture(bytes)
      return { wasm: product.bytes, receipt: product.operation.receipt }
    })
    for (const emitReferences of [true, false]) {
      const options = { emitSymbols: true, emitReferences, prepare }
      const staged = stageProgram(input, destination, {}, undefined, options)
      const files = readdirSync(out).sort()
      assert.deepEqual(files, stagedProgramFiles("guest", options, 0).toSorted())
      assert.equal(files.includes("guest-prepared.ts"), emitReferences)
      assert.equal(files.includes("guest-symbols.ts"), emitReferences)
      const symbols = readFileSync(resolve(out, "guest-symbols.json"))
      const bytes = readFileSync(destination)
      const { receipt } = validatePreparedProgram(staged, bytes, undefined, symbols)
      assert.deepEqual(receipt.output, staged.output)
      assert.throws(
        () => validatePreparedProgram(staged, bytes),
        /Missing declared program symbols/,
      )
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
