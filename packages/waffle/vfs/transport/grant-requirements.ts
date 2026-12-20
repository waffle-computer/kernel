import { atomicsLoad, atomicsStore } from "../../proc/intrinsics/core.js"
import {
  GRANT_REQUIREMENT_SLOTS,
  GRANT_RIGHT_ANY_OF,
  GRANT_RIGHT_NONE,
  GRANT_RIGHT_HOLD,
  GRANT_RIGHT_INHERITING,
  GrantRequirementWord,
  VfsOpcode,
  WORD_GRANT_REQUIREMENTS,
  loadU64,
  storeI64,
} from "./lane-layout.js"

/**
 * A WASI right a request runs under: the entry held for `fd` must have `right` in
 * its exact grant (all of its bits, or with `anyOf` any one) when the kernel starts the request.
 */
export interface GrantRequirement {
  /** Local evidence only. The kernel always checks the grant itself. */
  readonly generation?: number | undefined
  readonly fd: number
  readonly inheriting?: boolean
  readonly right: bigint
  readonly anyOf: boolean
}

export const NO_GRANT_REQUIREMENTS: readonly GrantRequirement[] = []

/**
 * Slot bookkeeping may touch another slot inside a grant scope. Dropping a download
 * needs only its lane key, even if the handler has closed the directory.
 */
export function carriesGrantRequirements(opcode: number): boolean {
  return (
    opcode !== VfsOpcode.DROP_DOWNLOAD &&
    opcode !== VfsOpcode.ROOT_GRANT &&
    opcode !== VfsOpcode.DESCRIBE_SLOT &&
    opcode !== VfsOpcode.NARROW_GRANT &&
    opcode !== VfsOpcode.CLOSE &&
    opcode !== VfsOpcode.CLOSE_MANY &&
    opcode !== VfsOpcode.RESERVE_FD &&
    opcode !== VfsOpcode.EVENT_FD_UNWATCH &&
    opcode !== VfsOpcode.EPOLL_NOTIFY_SIGNAL
  )
}

function requirementWord(slot: number, word: number): number {
  return WORD_GRANT_REQUIREMENTS + slot * GrantRequirementWord.STRIDE + word
}

/** Publish `requirements` into a lane header, clearing the unused slots. */
export function storeGrantRequirements(
  ctrl: Int32Array,
  requirements: readonly GrantRequirement[],
): void {
  for (let slot = 0; slot < GRANT_REQUIREMENT_SLOTS; slot++) {
    const requirement = slot < requirements.length ? requirements[slot] : undefined
    const rights = requirement === undefined ? GRANT_RIGHT_NONE : encodedRights(requirement)
    atomicsStore(ctrl, requirementWord(slot, GrantRequirementWord.FD), requirement?.fd ?? 0)
    storeI64(
      ctrl,
      requirementWord(slot, GrantRequirementWord.RIGHT_LO),
      requirementWord(slot, GrantRequirementWord.RIGHT_HI),
      rights,
    )
  }
}

function encodedRights(requirement: GrantRequirement): bigint {
  if (requirement.right === 0n && !requirement.anyOf && !requirement.inheriting) {
    return GRANT_RIGHT_HOLD
  }
  const flags =
    (requirement.inheriting ? GRANT_RIGHT_INHERITING : 0n) |
    (requirement.anyOf ? GRANT_RIGHT_ANY_OF : 0n)
  return requirement.right | flags
}

/** The requirements a lane header names. */
export function loadGrantRequirements(ctrl: Int32Array): readonly GrantRequirement[] {
  let requirements = NO_GRANT_REQUIREMENTS
  for (let slot = 0; slot < GRANT_REQUIREMENT_SLOTS; slot++) {
    const rights = loadU64(
      ctrl,
      requirementWord(slot, GrantRequirementWord.RIGHT_LO),
      requirementWord(slot, GrantRequirementWord.RIGHT_HI),
    )
    if (rights === GRANT_RIGHT_NONE) continue
    requirements = requirements.concat({
      fd: atomicsLoad(ctrl, requirementWord(slot, GrantRequirementWord.FD)),
      right:
        rights === GRANT_RIGHT_HOLD ? 0n : rights & ~(GRANT_RIGHT_ANY_OF | GRANT_RIGHT_INHERITING),
      ...((rights & GRANT_RIGHT_INHERITING) !== 0n ? { inheriting: true } : {}),
      anyOf: (rights & GRANT_RIGHT_ANY_OF) !== 0n,
    })
  }
  return requirements
}
