# Give a program JavaScript of its own

Some programs need JavaScript beside their WebAssembly module: a language runtime that uses the
browser's engine, for example. A page names a module that has this JavaScript, the adapter, and
registers the program with it:

```ts
import { createRuntime } from "@waffle-os/runtime"

const runtime = createRuntime({ onError: console.error })
runtime.registerAdapter("scripts", new URL("/scripts.js", location.href))
runtime.registerProgram("/usr/bin/js", {
  adapter: "scripts",
  source: async () => new Uint8Array(await (await fetch("/js.wasm")).arrayBuffer()),
})
```

This works in the current source tree and not in the release on npm, see
[release status](../status.md#this-checkout-is-between-two-kernels).

`registerAdapter()` loads nothing. A name can have one adapter at a time, and a program needs one that is
registered already. Both calls return a function that takes the registration back. Without its name, an
adapter still belongs to the programs that were registered with it, and without its registration a
program that runs goes on.

## Write an adapter

The default export of the module gets the program's memory and its connection to the kernel, and answers
what it adds:

```ts
import type { MakeAdapter } from "@waffle-os/runtime/adapter"

const makeAdapter: MakeAdapter = (guest) => ({
  imports: {
    js: {
      print: (from: number, length: number) => {
        const text = guest.take(from >>> 0, length >>> 0)
        if (text) console.log(new TextDecoder().decode(text))
      },
    },
  },
})
export default makeAdapter
```

- `imports` are added to those of the kernel, and win where both have the same name.
- `start(exports)` runs before `_start`.
- `after(instance)` runs when `_start` has returned. The program ends when its promise is fulfilled, with
  the number that it answers as status.
- `dispatch()` runs the program's handlers for one signal, instead of the dispatcher in its module.

Each process has a Worker of its own, which loads the module when the process starts. When it can't be
loaded, or has no such export, the start fails as for a file that isn't a program (`ENOEXEC`, and 126 in a
shell), and the option `onError` of `createRuntime()` hears why.

## Wait for something without holding up JavaScript

A call that waits in the kernel holds up the whole Worker, with its timers and promises. The adapter gets a
second argument for that, `lane`. The first word of `lane.news` changes when there is something to look at: a
signal, a child that ended, or a descriptor that `poll_oneoff` has found not ready.

```ts
const { news } = lane
for (;;) {
  const heard = Atomics.load(news, 0)
  // Calls `poll_oneoff` with a timeout of 0. True when a descriptor was ready.
  if (handleWhatIsReady()) continue
  await Atomics.waitAsync(news, 0, heard).value
}
```

- **Wait only after a `poll_oneoff` that found nothing.** When it finds one descriptor ready, the kernel
  watches none of the others. A program that waits then may never hear of them, for example of a child's
  output. So deal with what is ready, and ask again.
- Name all descriptors in one call. Only those of the last `poll_oneoff` are sure to be watched.
- Read the word before that call. What happens in between then ends the wait at once.

## What the program's scripts can reach

A program with an adapter always has a Worker of its own, without the kernel's memory. Its calls go to the
kernel through two small buffers. The scripts of the program run in the same realm as the adapter, so treat
everything that the adapter keeps as something that they can reach.

Once the adapter is loaded, that Worker keeps only the globals on a list. The browser's storage, Workers
and network, such as `fetch`, `XMLHttpRequest` and `WebSocket`, are closed for the program's scripts. The
adapter's module runs before that and may keep a function for itself. What it hands to scripts is then its
own responsibility: a `fetch` that they can call has the page's origin, and the kernel's network knows
nothing of it.

`import()` is part of the language and no global, so scripts can still load modules from any address, and
an address can carry data away. To close that too, serve `/runner.js` with a `Content-Security-Policy` whose
`script-src` names only what the adapter loads.

A page can't limit the JavaScript memory of a Worker. A script that fills it can end the whole tab.

## Which files have the adapter

The kernel looks at the file that it has opened, not at the name:

- Links to the program have its adapter, so `node` can be a link to `bun`.
- A copy has none, and neither has another file that takes the program's place.
- A program that somebody writes to loses its adapter, and its file is no longer the page's. To get it back,
  take the registration back, delete the file and register the program again.

A page can have up to 128 paths with an adapter. Scripts can't have one. A script whose first line names
such a program starts that one, with its adapter.
