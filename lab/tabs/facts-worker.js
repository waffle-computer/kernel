// A Worker of the facts page: holds a file, a lock and an IndexedDB connection, and says when any of them ends.
const later = (ms) => new Promise((r) => setTimeout(r, ms))
const settle = (work, ms = 2000) => Promise.race([Promise.resolve().then(work).then((v) => (v === undefined ? "ok" : `ok ${v}`), (e) => `${e.name}: ${e.message}`), later(ms).then(() => "never settles")])
let handle, file
const events = []
const ops = {
  async hold({ name }) {
    const root = await navigator.storage.getDirectory()
    file = await root.getFileHandle(name, { create: true })
    handle = await file.createSyncAccessHandle()
    handle.write(new Uint8Array(4096), { at: 0 })
    handle.flush()
    await new Promise((held, failed) => navigator.locks.request(`file:${name}`, () => (held(), new Promise(() => {}))).catch(failed))
  },
  async watch({ name }) {
    const db = await new Promise((r, j) => { const q = indexedDB.open(name); q.onupgradeneeded = () => q.result.createObjectStore("s"); q.onsuccess = () => r(q.result); q.onerror = () => j(q.error) })
    db.onclose = () => events.push(["worker close event", Date.now()])
  },
  events: () => events,
  /** Try to open a file that another tab holds, `count` times, and once it is free say when. */
  async contend({ name, count }) {
    const f = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true })
    const times = []
    let error = ""
    for (let i = 0; i < count; i++) {
      const from = performance.now()
      try { (await f.createSyncAccessHandle()).close(); error = "opened" } catch (e) { error = e.name }
      times.push(performance.now() - from)
    }
    times.sort((a, b) => a - b)
    return { error, medianMs: times[times.length >> 1], maxMs: times.at(-1) }
  },
  async take({ name }) {
    const f = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true })
    let lockAt = 0
    const lock = new Promise((r) => navigator.locks.request(`file:${name}`, () => { lockAt = Date.now(); r(); return new Promise(() => {}) }))
    self.ready = true
    let tries = 0
    let openAt = 0
    const spin = (async () => { for (;;) { try { tries++; await f.createSyncAccessHandle(); openAt = Date.now(); return } catch { await later(1) } } })()
    await lock
    await spin
    return { lockAt, openAt, tries }
  },
  /** After WebKit's network process went away: the old handle, and the way back. */
  async back({ name }) {
    const old = await settle(() => { handle.write(new Uint8Array(1), { at: 0 }) })
    const closed = await settle(() => handle.close())
    const from = performance.now()
    const again = await settle(async () => {
      const f = await (await navigator.storage.getDirectory()).getFileHandle(name)
      const h = await f.createSyncAccessHandle()
      const size = h.getSize()
      h.close()
      return `size ${size}`
    })
    return { old, closed, again, ms: performance.now() - from }
  },
  /** Sleep as the disk Worker does, and do what the page writes into word 0: 1 is "write and flush", 2 is "come back". */
  async sleep({ memory, napMs }) {
    const w = new Int32Array(memory)
    for (;;) {
      Atomics.wait(w, 0, 0, napMs || Infinity)
      const order = Atomics.exchange(w, 0, 0)
      if (order === 2) return "back"
      if (order !== 1 && order !== 3) continue
      let said = 1
      // 3 is the same far behind the end, for which a browser may have to ask for more room.
      try { if (order === 3) handle.truncate(64 << 20); handle.write(new Uint8Array([7]), { at: order === 3 ? 63 << 20 : 1 }); handle.flush() } catch (e) { said = e.name === "InvalidStateError" ? 2 : 3 }
      Atomics.store(w, 1, said)
    }
  },
  /**
   * Ask the browser's storage the same few things again and again, for `ms`. A list of what it said, with the time of the first
   * and last answer of each kind. A question without an answer for `limit` ms is left alone.
   */
  async question({ ms, limit }) {
    const old = await navigator.storage.getDirectory()
    const said = []
    const from = performance.now()
    const now = () => Math.round(performance.now() - from)
    const ask = async (what, work) => {
      const at = now()
      const answer = await settle(work, limit)
      const last = said.findLast((row) => row.what === what)
      if (last?.answer === answer) return Object.assign(last, { until: now(), times: last.times + 1 })
      said.push({ what, answer, asked: at, first: now(), until: now(), times: 1 })
    }
    const asks = {
      root: () => navigator.storage.getDirectory().then(() => "a root"),
      "old root against a new one": async () => old.isSameEntry(await navigator.storage.getDirectory()),
      "two new roots": async () => (await navigator.storage.getDirectory()).isSameEntry(await navigator.storage.getDirectory()),
      "find the file": async () => (await (await navigator.storage.getDirectory()).getFileHandle(file.name)).name,
      "size of the open file": () => handle.getSize(),
    }
    await Promise.all(Object.entries(asks).map(async ([what, work]) => {
      while (now() < ms) {
        await ask(what, work)
        await later(1)
      }
    }))
    return said
  },
  /** Do one thing as soon as the page has written word 0, and say how many milliseconds it took. The page is busy meanwhile. */
  async beside({ memory, what }) {
    const root = await navigator.storage.getDirectory()
    const steps = {
      flush: () => { handle.write(new Uint8Array(4096), { at: 0 }); handle.flush() },
      "ask for the root": () => navigator.storage.getDirectory(),
      "ask for the root and compare it": async () => root.isSameEntry(await navigator.storage.getDirectory()),
      "take a lock": () => navigator.locks.request("beside", () => {}),
      "close and open the file": async () => { handle.close(); handle = await file.createSyncAccessHandle() },
    }
    Atomics.wait(new Int32Array(memory), 0, 0)
    const from = performance.now()
    await steps[what]()
    return Math.round((performance.now() - from) * 10) / 10
  },
  /** A new tab's first files: make one, write, and keep it open. */
  async found({ name }) {
    const root = await navigator.storage.getDirectory()
    const f = await root.getFileHandle(name, { create: true })
    handle = await f.createSyncAccessHandle()
    handle.write(new Uint8Array(8192).fill(9), { at: 0 })
    handle.flush()
  },
  async exists({ name }) {
    return settle(async () => (await (await navigator.storage.getDirectory()).getFileHandle(name), "there"), 5000)
  },
  /** Open a file in a mode that is meant for several handles, and keep it. */
  async share({ name, mode }) {
    return settle(async () => {
      const h = await (await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true })).createSyncAccessHandle({ mode })
      return `opened, mode ${h.mode}`
    })
  },
  async peek({ name }) {
    return settle(async () => {
      const h = await (await (await navigator.storage.getDirectory()).getFileHandle(name)).createSyncAccessHandle()
      const b = new Uint8Array(2)
      h.read(b, { at: 0 })
      handle = h
      return `opened, byte 1 is ${b[1]}`
    })
  },
  shut: () => settle(() => handle.close(), 1000),
  async read() { return settle(() => { const b = new Uint8Array(2); handle.read(b, { at: 0 }); return `byte 1 is ${b[1]}` }) },
  async write() { return settle(() => { handle.write(new Uint8Array(1), { at: 0 }); handle.flush() }) },
}
onmessage = async ({ data: { id, op, args } }) => {
  let value
  try { value = await ops[op](args ?? {}) } catch (error) { value = `threw ${error}` }
  postMessage({ id, value })
}
