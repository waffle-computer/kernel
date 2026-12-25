/** Programs whose JavaScript runs in their Worker's realm. `attack` tries to do harm with all that such a realm can reach. */
import type { Cases } from "../../combined/check.ts"
import { MAY_STAY } from "../../../packages/waffle/kernel/lane/realm-names.ts"

const js = (script: string): string => `jsguest -e '${script}'`
/**
 * It gets hold of the lane by watching what the program's own code hands to `Atomics`, and then writes anything at all
 * into the buffers, asks for calls that do not exist, and goes on using the lane.
 */
const ATTACK = `
const { add, load, store, notify } = Atomics
const seen = new Set()
Atomics.load = (words, at) => { seen.add(words); return load(words, at) }
Atomics.add = (words, at, by) => { seen.add(words); return add(words, at, by) }
os.read("/work/f")
let x = Number(os.read("/work/seed")) | 0
const random = () => (x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff) >>> 8
for (let round = 0; round < 300; round++) {
  for (const words of seen) {
    const all = new Int32Array(words.buffer)
    for (let i = 0; i < 6; i++) store(all, random() % all.length, random() % 3 ? random() % 90 - 4 : random() << 9)
    notify(all, 0)
  }
  if (round % 50 === 49) os.read("/work/f")
}`

export const LANE_CASES: Cases = [
  [js(`os.write("hello\\n")`), "hello\n"],
  [`cd /work; echo data > f; ${js(`os.write(os.read("f"))`)}`, "data\n"],
  [`echo 'os.write("from a file")' > /work/s.js; jsguest /work/s.js`, "from a file"],
  [js(`const { status, out } = os.run("echo a; exit 3"); os.write(out + status + "\\n")`), "a\n3\n"],
  [js(`for (let i = 0; i < 5; i++) os.write(os.run("echo child " + i).out)`), "child 0\nchild 1\nchild 2\nchild 3\nchild 4\n"],
  [`${js(`os.write("x".repeat(60000).repeat(5))`)} | wc -c`, "300000\n"],
  [`seq 1 20000 > /work/n; ${js(`os.write(String(os.read("/work/n").length) + "\\n")`)}; wc -c < /work/n`, "108894\n108894\n"],
  [`${js(`throw new Error("broken")`)}; echo $?`, "1\n"],
  [`${js(`const f = () => f() + 1; f()`)}; echo $?`, "139\n"],
  [`${js(`for (;;);`)} & kill -9 $!; wait $!; echo $?`, "137\n"],
  [`${js(`os.write("up\\n"); for (;;);`)} > /work/up & while ! [ -s /work/up ]; do :; done; kill $!; wait $!; echo $?`, "143\n"],
  // It waits for its child when the signal comes. The child is not told.
  [`${js(`os.run("echo $$ > /work/pid; while :; do :; done")`)} & while ! [ -s /work/pid ]; do :; done; kill $!; wait $!; echo $?; kill -9 $(cat /work/pid)`, "143\n"],
  [`for i in 1 2 3 4; do ${js(`os.write(os.run("echo same").out)`)} & done; wait`, "same\nsame\nsame\nsame\n"],
  // Each ends only when it has seen all three.
  [
    `cd /work; rm -f here*; for i in 1 2 3; do ${js(`os.write("here\\n"); while (os.run("cat /work/here? | wc -c").out.trim() !== "15");`)} > here$i & done; wait; cat here?`,
    "here\nhere\nhere\n",
  ],
  // While it waits for a child, its timers go on.
  [
    js(`let ticks = 0; setInterval(() => ticks++, 1); const { pid, fd } = os.start("i=0; while [ $i -lt 100000 ]; do i=$((i+1)); done; echo late"); return (async () => {
      for (let heard = os.heard(); !os.isReady(fd); heard = os.heard()) await os.news(heard)
      os.write(os.finish(pid, fd).out + (ticks > 3 ? "ticked\\n" : "stood still\\n")) })()`),
    "late\nticked\n",
  ],
  // Nobody wakes it when a timer that it has looked at is due, and nothing else happens here for seconds.
  [
    js(`const fd = os.timer(50); const later = new Promise((done) => setTimeout(done, 4000, true)); return (async () => {
      for (let heard = os.heard(); !os.isReady(fd); heard = os.heard())
        if (await Promise.race([os.news(heard).then(() => false), later])) return void os.write("nobody said so\\n")
      os.write("due\\n") })()`),
    "due\n",
  ],
  // It waits for time only, and its next call holds it. Its parent hears of the stop, and of the end only after it goes on.
  [
    `${js(`return (async () => { os.write("up\\n"); let ticks = 0
      for (let heard = os.heard(); ticks < 40; heard = os.heard(), ticks++) { await Promise.race([os.news(heard), new Promise((done) => setTimeout(done, 5))]); os.isReady(0) }
      os.write("over\\n") })()`)} > /work/up & while ! [ -s /work/up ]; do :; done; kill -STOP $!; sleep 0.4; cat /work/up; kill -CONT $!; wait $!; cat /work/up`,
    "up\nup\nover\n",
  ],
  // Bun gives scripts clocks of its own, which ask the program for the time.
  [js(`performance.now = () => os.now(); console.error = () => os.now(); os.write(performance.now() > 0 ? "a time\\n" : "none\\n")`), "a time\n"],
  // What the kernel relies on in this origin is not there for scripts, nor the browser's network, nor any name that a browser adds.
  [js(`os.write([typeof navigator, typeof indexedDB, typeof caches, typeof Worker, typeof BroadcastChannel, typeof fetch, typeof WebSocket].join() + "\\n")`), "undefined,undefined,undefined,undefined,undefined,undefined,undefined\n"],
  [
    js(`const may = new Set("${Array.from(MAY_STAY).join(" ")}".split(" "))
      const namesOf = (owner) => owner === EventTarget.prototype ? [] : Object.getOwnPropertyNames(owner).concat(namesOf(Object.getPrototypeOf(owner)))
      const names = namesOf(globalThis); os.write(names.filter((name) => !may.has(name)).join() + " " + ["Object", "ReadableStream", "crypto"].every((name) => names.includes(name)) + "\\n")`),
    " true\n",
  ],
  // An adapter can put something of its own into each place, and loads the modules of its scripts from memory.
  [
    js(`Object.assign(globalThis, { fetch: 1, postMessage: 2 }); Object.defineProperty(globalThis, "navigator", { value: 3 }); os.write([fetch, postMessage, navigator].join() + "\\n")
      return import(URL.createObjectURL(new Blob(["export default 4"], { type: "text/javascript" }))).then((module) => os.write(module.default + "\\n"))`),
    "1,2,3\n4\n",
  ],
  [
    js(`return new Promise((done) => { addEventListener("unhandledrejection", (event) => { event.preventDefault(); os.write("heard " + event.reason + "\\n"); done() }); Promise.reject("this") })`),
    "heard this\n",
  ],
  [`${js(`os.write(os.run("jsguest -e \\"os.write(String(6*7))\\"").out + "\\n")`)}`, "42\n"],
]
const timed = (call: string): [string, string] => [`head -c 1048576 /dev/zero > /work/big; costs-lane ${call} 3 2 /work/big | wc -l`, "2\n"]
/** One for each call that `costs.c` can time, and signals between programs that the same Worker answers. */
export const CALL_CASES: Cases = ["pid", "stat", "open", "read4k", "read64k", "read1m", "pipe", "round", "child"].map(timed).concat([
  // As on main, a trap ends a program with status 1.
  [`costs wild; echo $?; costs-lane wild; echo $?`, "1\n1\n"],
  [`rm -f /work/up; ${js(`os.write("up\\n"); for (;;);`)} > /work/up & while ! [ -s /work/up ]; do :; done; jsguest -e "os.kill($!, 9)"; wait $!; echo $?`, "137\n"],
])
/** Each with another seed. What it answers does not matter, only what is left of the kernel. */
export const attacks = (count: number): readonly string[] =>
  Array.from({ length: count }, (_, i) => `echo f > /work/f; echo ${i * 7919 + 1} > /work/seed; jsguest /work/attack.js > /dev/null 2>&1; :`)
export const ATTACK_SCRIPT = ATTACK

/** What the Worker sleeps on that answers all lanes. Each call adds to it. */
const FIND_BELL = `const { add } = Atomics; const seen = new Set(); Atomics.add = (words, at, by) => { seen.add(words); return add(words, at, by) }
  os.read("/work/f"); Atomics.add = add; const bell = Array.from(seen).find(({ length }) => length === 16)`
const RINGS_FOR_EVER = `echo f > /work/f; rm -f /work/up; ${js(`${FIND_BELL}; os.write("up\\n"); for (;;) bell.fill(0)`)} > /work/up`
/** It writes into the bell without an end. The script goes on once it does, and has its number in `$!`. */
export const RINGER = `${RINGS_FOR_EVER} & while ! [ -s /work/up ]; do :; done`
const USUAL = js(`for (let i = 0; i < 20; i++) os.run(":"); os.write("still here\\n")`)
/** What one program does to its own Worker, or to the one that answers, and how it goes on for all others. */
export const HARM_CASES: Cases = [
  // It writes once, while the other Worker sleeps.
  [
    `echo f > /work/f; ${js(`${FIND_BELL}; const end = os.now() + 100; while (os.now() < end); bell.fill(0); os.write("rang\\n")`)}; ${USUAL}`,
    "rang\nstill here\n",
  ],
  [`${RINGER}; ${USUAL}; kill -9 $!; wait $!; echo $?; ${USUAL}`, "still here\n137\nstill here\n"],
  // It ends its own Worker, and no message says so.
  [`${js(`os.closeWorker(); return new Promise((done) => setTimeout(done, 50))`)}; echo $?`, "137\n"],
  [`${js(`os.write("up\\n"); os.closeWorker(); os.write("on\\n"); return new Promise(() => {})`)}; echo $?`, "up\non\n137\n"],
  // An error that nobody catches ends nothing, also before the first call.
  [`${js(`setTimeout(() => { throw new Error("late") }, 10); return new Promise((done) => setTimeout(done, 100))`)}; echo $?`, "0\n"],
  // What it throws has no text, or throws again when somebody looks at it.
  [`${js("throw Object.create(null)")}; echo $?`, "1\n"],
  [`${js(`throw new Proxy({}, { get() { throw 1 }, getPrototypeOf() { throw 2 } })`)}; echo $?`, "1\n"],
  [USUAL, "still here\n"],
]
