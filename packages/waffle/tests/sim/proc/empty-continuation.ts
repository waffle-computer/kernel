import { InterruptProfile } from "../../../core/interrupt-profile.js"
import { recordContinuationImage } from "../../../interrupt/companion-store.js"
import { ContinuationAbi } from "../../../interrupt/continuation-abi.js"
import { MapPolicy, MapProfile, type RewindMap } from "../../../interrupt/rewind-map.js"
import type { ActiveDataRange } from "../../../memory/active-data.js"

export function recordEmptyContinuationImage(
  module: WebAssembly.Module,
  sha256: string,
  activeData?: ActiveDataRange,
): void {
  const emptyAccessor = {
    getFidx: undefined,
    getHiFidx: undefined,
    getGlobals: [],
    setFidx: undefined,
    setGlobals: [],
  }
  const rewindMap: RewindMap = {
    abiRevision: ContinuationAbi.abi_revision,
    profile: MapProfile.Ordinary,
    policy: MapPolicy.Countdown,
    interval: 1,
    totalFunctions: 0,
    importedFunctions: 0,
    fatalFidx: 0,
    rawWaitFidxs: undefined,
    startFidx: undefined,
    startWrapperFidx: undefined,
    modeGlobal: 0,
    topGlobal: 1,
    chunkGlobal: 2,
    limitGlobal: 3,
    startedGlobal: 4,
    arenaGlobal: 5,
    abiGlobal: 6,
    countdownGlobal: 7,
    globalsPayloadBytes: 0,
    savedGlobals: [],
    accessors: [emptyAccessor, emptyAccessor, emptyAccessor, emptyAccessor, emptyAccessor],
    leafFidx: 0,
    rootWrapperFidx: 0,
    rewindFidx: 0,
    growFidx: 0,
    popChunkFidx: 0,
    recordHelpers: undefined,
    threadRoots: undefined,
    waitWrappers: undefined,
    copiesTableIdx: 0,
    funcsTableIdx: 1,
    guestTables: [],
    tagCount: 0,
    layouts: [],
    closures: [],
  }
  const profile = InterruptProfile.Ordinary
  recordContinuationImage(module, sha256, profile, new Uint8Array(0), rewindMap, activeData)
}
