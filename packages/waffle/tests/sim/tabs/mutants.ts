import type { SuiteMutant } from "../engine.ts"
import { TabsRule as Rule } from "./names.ts"
import { pageFile, storeFile } from "./sources.ts"

const PRESENCE = pageFile("api/tabs/presence.ts")
const TURN = pageFile("api/tabs/turn.ts")
const PARKING = pageFile("api/life/parking.ts")
const DISK_LOOP = storeFile("disk-loop.ts")
const DISK_OPEN = pageFile("disk-open.ts")
const DISK_WATCH = storeFile("disk-watch.ts")
const OWN_DISK = pageFile("own-disk.ts")

/** Where a disk Worker in line asks for the owner, and only without a file. */
const FILE_GATES = "    if (!(await left.folder.hasAny())) await takeFromLeft(left, over)\n"
/** An end that saves. What it answers after that comes from `isAllSaved`. */
const LAST_SAVE = "    if (!returning(state)) await this.saveAndClose(w, limitMs)\n"

/** One for each rule and for each exception from one. */
export const mutants: readonly SuiteMutant[] = [
  {
    name: "comes-back-without-the-lock",
    file: DISK_LOOP,
    find: "    await takeLock(signal)\n",
    replace: "    void takeLock\n",
    caughtBy: Rule.ONE_WRITER,
  },
  {
    name: "comes-back-although-somebody-has-written",
    file: DISK_LOOP,
    find: "    if (!disk.isStillMine())\n",
    replace: "    if (disk === undefined)\n",
    caughtBy: Rule.ONE_WRITER,
  },
  {
    // Beside a tab that another one has written after.
    name: "every-second-return-costs-the-runtime",
    file: DISK_LOOP,
    find: "    if (!disk.isStillMine())\n",
    replace: "    if (!disk.isStillMine() || Atomics.load(w, Head.CHANGES) % 2 === 0)\n",
    caughtBy: Rule.KEEPS_RUNTIME,
  },
  {
    // Beside a tab that loses its runtime to one that has the volume for longer than it may wait.
    name: "gives-up-too-soon-on-its-volume",
    file: DISK_OPEN,
    find: "const RETURN_MS = 1000\n",
    replace: "const RETURN_MS = 350\n",
    caughtBy: Rule.KEEPS_RUNTIME,
  },
  {
    name: "leads-while-parked",
    file: PRESENCE,
    find: "    if (hadLease && this.turn === turn) this.isParked()\n",
    replace: "",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    name: "leads-before-it-has-its-volume-back",
    file: PARKING,
    find: `    while (isComingBack(w) && !isGone())
      await changeOrLook(w, Head.FILE_STATE, fileState(w), LOOK_MS)
    if (this.isAway || this.isEnding || fileState(w) !== FileState.OPEN) return
`,
    replace: "    if (this.isAway || this.isEnding || isGone()) return\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    name: "leads-after-a-clear",
    file: PRESENCE,
    find: "    if (loss.reason !== OwnerLossReason.Superseded) return void this.end(errorOf(loss))\n",
    replace: "    if (loss.reason !== OwnerLossReason.Superseded) return\n",
    caughtBy: Rule.OLD_ENDS,
  },
  {
    name: "seen-follower-stays-out-of-the-line",
    file: PRESENCE,
    find: "    if (role === Role.Follower) this.standInLine()\n",
    replace: "",
    caughtBy: Rule.SETTLES,
  },
  {
    name: "seen-page-does-not-ask-again",
    file: PRESENCE,
    find: "    if (role === Role.Joining && !this.question) this.join()\n",
    replace: "",
    caughtBy: Rule.SETTLES,
  },
  {
    name: "says-nothing-of-a-silent-leader",
    file: TURN,
    find: "    this.patience = setTimeout(onSilence, ms)\n",
    replace: "",
    caughtBy: Rule.SAYS_SILENT,
  },
  {
    name: "leader-does-not-say-that-it-is-ready",
    file: PRESENCE,
    find: "    if (this.current.role !== Role.Starting) return this.sayHere()\n",
    replace: "    if (this.current.role !== Role.Starting) return\n",
    caughtBy: Rule.KNOWS_READY,
  },
  {
    name: "published-state-stays-with-the-leader",
    file: pageFile("api/tabs/lease.ts"),
    find: "state: structuredClone(state) }\n    this.onNews()\n",
    replace: "state: structuredClone(state) }\n",
    caughtBy: Rule.SEES_PUBLISHED,
  },
  {
    name: "starts-while-hidden",
    file: PRESENCE,
    find: "    if (this.isSeen) this.start()\n",
    replace: "    this.start()\n",
    caughtBy: Rule.STARTS_SEEN,
  },
  {
    name: "hidden-follower-stays-in-line",
    file: PRESENCE,
    find: "    this.leaveLine()\n    if (this.turn && ",
    replace: "    if (this.turn && ",
    caughtBy: Rule.HIDDEN_LEAVES_LINE,
  },
  {
    // One that comes back may wait for a second, but not for as long as it takes.
    name: "waits-for-its-volume-without-end",
    file: DISK_OPEN,
    find: "      { onBusy: Busy.Error, reloadGraceMs: RETURN_MS },\n",
    replace: "      { onBusy: Busy.Wait, reloadGraceMs: RETURN_MS },\n",
    caughtBy: Rule.SAYS_SILENT,
  },
  {
    name: "hidden-tab-waits-on-for-its-volume",
    file: DISK_LOOP,
    find: "      if (this.isGivenUp) return undefined\n",
    replace: "",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    name: "hidden-tab-goes-on-opening-its-file",
    file: DISK_LOOP,
    find: "      if (!this.isGivenUp) return await file.reopen(signal)\n",
    replace: "      if (!this.isGivenUp) return await file.reopen()\n",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    name: "closes-the-file-of-a-tab-that-is-seen-again",
    file: storeFile("disk-hold.ts"),
    find: "  Atomics.load(w, Head.DISK_HOLD) === heard\n",
    replace: "  w !== undefined\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    name: "starts-on-in-a-page-that-is-left",
    file: PARKING,
    find: "    if (!this.w) return this.giveUp()\n    this.isAway = true\n    const note",
    replace: "    if (!this.w) return\n    this.isAway = true\n    const note",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    // Not in the last save, which would be excused.
    name: "parks-with-the-volume",
    file: PARKING,
    find: "    letGo(this.w)\n",
    replace: "",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    // Beside a disk Worker that was just done with a save: this one has had the time.
    name: "keeps-the-volume-after-its-last-save",
    file: DISK_LOOP,
    find: "    file.close()\n    await giveLockBack()\n",
    replace: "    await after(80)\n    file.close()\n    await giveLockBack()\n",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    name: "left-page-keeps-the-volume",
    file: PARKING,
    find: "    leaveVolume(this.w, note, this.view.lastSaveMs)\n",
    replace: "    if (this.isOver) leaveVolume(this.w, note, this.view.lastSaveMs)\n",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    // The browser can stop a page that has just taken the turn from its own disk Worker, and then that turn is never over.
    name: "waits-only-for-the-turn-of-its-leader",
    file: DISK_WATCH,
    find: "        await whenOneReleased(locks, [this.turn.name, lifeLock(life)], signal)\n",
    replace: "        await whenReleased(locks, this.turn.name, signal)\n",
    caughtBy: Rule.SETTLES,
  },
  {
    // As it was once: a page that is stopped before it hears the answer has the volume.
    name: "looks-at-the-volume-by-asking-for-it",
    file: DISK_WATCH,
    find: "  isTaken(locks, ownerLock(volume))\n",
    replace: "  isTaken(locks, volumeLock(volume))\n",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    // A page that only looks can be stopped with the lock beside the volume, too.
    name: "waits-for-a-page-that-looks",
    file: DISK_WATCH,
    find: "    endVolume = await holdLock(\n",
    replace: "    await Promise.all(beside)\n    endVolume = await holdLock(\n",
    caughtBy: Rule.SETTLES,
  },
  {
    // As it was once: Chromium ends the pages that it keeps for the way back.
    name: "looks-at-all-locks-when-it-joins",
    file: DISK_WATCH,
    find: "  isTaken(locks, ownerLock(volume))\n",
    replace: `  insist(async () =>
    (await locksBeside(locks as unknown as LockManager, volumeLock(volume))).length > 0)
`,
    caughtBy: Rule.LEAVES_KEPT,
  },
  {
    // As it was once: the lock comes just as the wait for it is given up, and the disk Worker sleeps before it hears that.
    name: "sleeps-on-a-lock-that-came-too-late",
    file: storeFile("web-locks.ts"),
    find: "    if (signal?.aborted) await answered(locks).catch(() => undefined)\n",
    replace: "",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    // As it was once: a page takes the lock from its dead disk Worker just as the next tab has got it.
    name: "does-not-notice-that-its-volume-was-taken",
    file: DISK_WATCH,
    find: "  const lose = (): void => void (isMine = false)\n",
    replace: "  const lose = (): void => {}\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // The other half of the same: whoever has got the lock can't know that it has to wait.
    name: "takes-a-lock-without-saying-so",
    file: DISK_WATCH,
    find: "  await locks.request(takingLock(volume), {}, () => takeFrom(volume, isMeant, locks))\n",
    replace: "  await takeFrom(volume, isMeant, locks)\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // Beside a page that takes the lock from its own disk Worker: this one takes it from whoever has it.
    name: "takes-the-lock-from-anybody",
    file: DISK_WATCH,
    find: "  const isMeant = (names: readonly string[]): boolean => names.includes(lifeLock(life))\n",
    replace: "  const isMeant = (names: readonly string[]): boolean => names.length > 0\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // Beside the same page: this one was busy after its look, and the next tab has the lock by then.
    name: "goes-by-an-old-look",
    file: DISK_WATCH,
    find: "    if (performance.now() - askedAt > LOOK_COUNTS_MS) continue\n",
    replace: "",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // As it was once: a page that is stopped as it takes the lock from its dead disk Worker keeps every other tab out.
    name: "leaves-the-volume-with-a-stopped-page",
    file: DISK_WATCH,
    find: "  if (over.aborted) return\n  const isPage",
    replace: "  if (over !== undefined) return\n  const isPage",
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    // Beside a page that is stopped just as it takes the lock from its own disk Worker: this one has the time to give it back.
    name: "keeps-the-lock-that-it-took",
    file: DISK_WATCH,
    find: "    await Promise.all(taking.map((name) => locks.request(name, { steal: true }, () => undefined)))\n",
    replace: `    const keep = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 600))
    await Promise.all(taking.map((name) => locks.request(name, { steal: true }, keep)))
`,
    caughtBy: Rule.STOPS_WITHOUT,
  },
  {
    // As it was once: after a clear the browser never ends the disk Worker of a page that is closed, and nobody takes the volume from it.
    name: "leaves-the-volume-with-a-worker-without-a-page",
    file: DISK_WATCH,
    find: "  await pause(STOPPED_MS)\n  while (!over.aborted) {\n",
    replace: "  await pause(STOPPED_MS)\n  while (over === undefined) {\n",
    caughtBy: Rule.SETTLES,
  },
  {
    // WebKit takes the locks of a page that it suspends, and that one's disk Worker is in the middle of a save.
    name: "takes-the-volume-of-a-worker-that-still-saves",
    file: DISK_WATCH,
    find: FILE_GATES,
    replace:
      "    await takeFromLeft({ ...left, folder: { ...left.folder, has: async () => false } }, over)\n",
    caughtBy: Rule.ONE_WRITER,
  },
  {
    // The same page after a clear: its disk Worker loses the volume and goes on writing. That must not reach the next tab's file.
    name: "gives-each-volume-the-same-file-name",
    file: storeFile("disk-file.ts"),
    find: "    const path = known ?? `${volume}.${crypto.randomUUID()}`\n",
    replace: "    const path = known ?? `${volume}.data`\n",
    caughtBy: Rule.ONE_WRITER,
  },
  {
    // Two tabs wait for the same dead disk Worker. The second one takes the volume from the first.
    name: "takes-the-volume-from-whoever-came-first",
    file: DISK_WATCH,
    find: "    names.includes(owner.life) && names.includes(owner.file)\n",
    replace: "    names.length > 0 || names.includes(owner.life)\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // As it was once: a disk Worker in line asks who has the volume although the owner is well.
    name: "asks-for-the-owner-although-the-site-has-its-file",
    file: DISK_WATCH,
    find: FILE_GATES,
    replace: "    await takeFromLeft(left, over)\n",
    caughtBy: Rule.LEAVES_KEPT,
  },
  {
    // As it was once: a page asks for all locks also when its disk Worker is gone.
    name: "asks-although-its-disk-worker-is-gone",
    file: pageFile("stuck-volume.ts"),
    find: "    if (isGone) return\n",
    replace: "",
    caughtBy: Rule.LEAVES_KEPT,
  },
  {
    // Beside a page that asks before it can have heard that its disk Worker is gone: this one has the time to hear it.
    name: "asks-long-after-its-disk-worker-is-gone",
    file: pageFile("stuck-volume.ts"),
    find: "    await answerOr(freeVolume(name, life, locks), undefined)\n",
    replace: `    await new Promise((resolve) => setTimeout(resolve, 200))
    await answerOr(freeVolume(name, life, locks), undefined)
`,
    caughtBy: Rule.LEAVES_KEPT,
  },
  {
    name: "says-never-that-its-turn-is-over",
    file: DISK_WATCH,
    find: "  if (isMine) return giveBack\n",
    replace: "  if (isMine) return endVolume\n",
    caughtBy: Rule.SETTLES,
  },
  {
    name: "believes-an-old-word-of-its-leader",
    file: PRESENCE,
    find: "|| (await this.asked(around.lock.isWith(life)))\n",
    replace: "|| this.isSeeking\n",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    name: "lease-ends-for-another-reason",
    file: PRESENCE,
    find: "    turn.park(PARKED)\n",
    replace: "    turn.park(LEFT)\n",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    name: "ends-without-its-error",
    file: PRESENCE,
    find: "    if (loss.reason !== OwnerLossReason.Superseded) return void this.end(errorOf(loss))\n",
    replace: "    if (loss.reason !== OwnerLossReason.Superseded) return void this.end()\n",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    // Beside the same advice where a clear has broken Chromium's files.
    name: "says-to-restart-the-browser-after-a-clear",
    file: PRESENCE,
    find: "    ? new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, CLEARED)\n",
    replace: '    ? new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, "Restart the browser")\n',
    caughtBy: Rule.TELLS_WHY,
  },
  {
    name: "parks-with-its-file-open",
    file: DISK_LOOP,
    find: "    file.close()\n    await giveLockBack()\n",
    replace: "    await giveLockBack()\n",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    // Beside a wait for a disk Worker that the page itself has ended: this one is gone.
    name: "waits-on-after-its-disk-worker-is-gone",
    file: pageFile("stuck-volume.ts"),
    find: "    late.abort()\n",
    replace: "    late.abort()\n    await new Promise((resolve) => setTimeout(resolve, 5000))\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    name: "goes-on-after-a-clear",
    file: DISK_LOOP,
    find: "    if (!file.isLost) throw new MountOver(FileState.CLEARED, CLEARED)\n",
    replace: "    this.settle(doubts)\n",
    caughtBy: Rule.OLD_ENDS,
  },
  {
    name: "ends-without-its-last-save",
    file: OWN_DISK,
    find: LAST_SAVE,
    replace: "    const isAllSaved = () => true\n",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    // Beside a wait for a dead disk Worker: this one lives, and has given its volume back.
    name: "waits-although-all-is-saved",
    file: OWN_DISK,
    find: "    await this.whileIn(w, isOpen, () => Math.max(untilQuiet(), closeEnd))\n",
    replace: "    await this.whileIn(w, () => true, () => Math.max(untilQuiet(), closeEnd))\n",
    caughtBy: Rule.LEADS_WITH_VOLUME,
  },
  {
    // Beside changes that are lost with a parked tab: that one has to say so.
    name: "loses-changes-without-a-word",
    file: OWN_DISK,
    find: "return wasSaved && !hasUnsaved(store)\n",
    replace: "return wasSaved || !hasUnsaved(store)\n",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    // Beside a tab that leaves without the volume, and with everything saved.
    name: "reports-a-loss-at-every-end",
    file: OWN_DISK,
    find: LAST_SAVE,
    replace: `${LAST_SAVE}    const isAllSaved = () => false\n`,
    caughtBy: Rule.SAVES_ALL,
  },
  {
    name: "reports-a-loss-that-is-none",
    file: OWN_DISK,
    find: "  if (state === FileState.CHANGED) return !hasUnsaved(store)\n",
    replace: "",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    // As it was once: it asks for its page's lock and for one of its own, and looks up the folder after that.
    name: "asks-for-a-lock-before-the-folder",
    file: DISK_OPEN,
    find: "  const look = { root: rootOf(site), sign: SiteSign.find() }\n",
    replace: `  await answered(navigator.locks)
  await answered(navigator.locks)
  const look = { root: rootOf(site), sign: SiteSign.find() }
`,
    caughtBy: Rule.ONE_WRITER,
  },
  {
    name: "ends-a-start-with-the-browsers-error",
    file: storeFile("disk-file.ts"),
    find: "    const sign = await look.sign\n",
    replace: "    if (error) throw error\n    const sign = await look.sign\n",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    // Beside a disk Worker that has just asked for the file when the site's data goes: this one asks only after that.
    name: "asks-for-its-file-long-after-its-look",
    file: storeFile("disk-file.ts"),
    find: "    const entry = await root.getFileHandle(path, { create: true })\n",
    replace:
      "    await pause(400)\n    const entry = await root.getFileHandle(path, { create: true })\n",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    // The browser breaks nothing then, but deletes the files of whoever came after the clear.
    name: "opens-a-file-long-after-it-was-found",
    file: DISK_OPEN,
    find: "        return await entry.createSyncAccessHandle()\n",
    replace: `        await new Promise((resolve) => setTimeout(resolve, 3000))
        return await entry.createSyncAccessHandle()
`,
    caughtBy: Rule.SAVES_ALL,
  },
  {
    // As it was once: Chromium can delete the files and leave the folder as it was, and a sign from the middle of the clear stays too.
    name: "compares-only-the-folder",
    file: storeFile("disk-file.ts"),
    find: "      isSame = await this.isThere()\n",
    replace: "      isSame = await isSameRoot(this.storage, this.root)\n",
    caughtBy: Rule.OLD_ENDS,
  },
  {
    // A clear came after it had compared the folder. Listed then, the old one breaks the site's files for everybody.
    name: "lists-the-folder-without-one-more-look",
    file: storeFile("disk-file.ts"),
    find: "  await stopIfMoved(look)\n  return listed(look.root)\n",
    replace: "  return listed(look.root)\n",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    // As it was once: the sign is from the middle of a clear, and the files go while the folder is listed. Made in the old folder, the
    // file breaks the site's files for everybody.
    name: "makes-its-file-after-a-look-at-the-sign-alone",
    file: storeFile("disk-file.ts"),
    find: "  await stopIfMoved(look)\n  if (path",
    replace: "  await stopIfCleared(foundOf(look.sign))\n  if (path",
    caughtBy: Rule.TELLS_WHY,
  },
  {
    name: "tries-on-after-a-clear",
    file: storeFile("disk-file.ts"),
    find: "    await stopIfCleared(sign)\n  }\n}\n",
    replace: "  }\n}\n",
    caughtBy: Rule.SETTLES,
  },
  {
    name: "begins-to-watch-without-a-look",
    file: DISK_WATCH,
    find: "  doubtFile(w)\n  const ms = youthLeft(sign)\n",
    replace: "  const ms = youthLeft(sign)\n",
    caughtBy: Rule.OLD_ENDS,
  },
  {
    // These two are both from before the clear, and share their locks.
    name: "old-follower-believes-a-newer-leader",
    file: PRESENCE,
    find: "|| (await this.asked(around.lock.isWith(life)))\n",
    replace: "|| this.current.role === Role.Follower\n",
    caughtBy: Rule.SETTLES,
  },
  {
    name: "does-not-watch-the-sites-data",
    file: DISK_WATCH,
    find: "    if (signal.aborted) end()\n",
    replace: "    if (!signal.aborted) end()\n",
    caughtBy: Rule.OLD_ENDS,
  },
  {
    // Beside a page that has waited for its last save as long as it may.
    name: "closed-page-does-not-wait-for-its-save",
    file: PARKING,
    find: "    leaveVolume(this.w, note, this.view.lastSaveMs)\n",
    replace: "    leaveVolume(this.w, note, 0)\n",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    name: "parked-tab-always-reports-a-loss",
    file: OWN_DISK,
    find: "return wasSaved && !hasUnsaved(store)\n",
    replace: "return false\n",
    caughtBy: Rule.SAVES_ALL,
  },
  {
    name: "listens-after-it-has-left",
    file: PRESENCE,
    find: "    for (const stop of this.stopListening) stop()\n",
    replace: "",
    caughtBy: Rule.LEAVES_CLEAN,
  },
  {
    name: "leaves-its-channel-open",
    file: PRESENCE,
    find: "    this.channel.close()\n",
    replace: "",
    caughtBy: Rule.LEAVES_CLEAN,
  },
]
