//! What is mounted. The name of a directory that a volume hides leads to the volume's root, so a walk needs nothing from here.
use crate::abi::layout::{MountState, head, mode_flag, mount, store};
use crate::at;
use crate::ids::{EntryId, InodeId, VolumeId};
use crate::packed::Packed;
use crate::rows::{row, row_at};
use crate::word::{OrZero, Word};
use core::iter::successors;

row! {
    Mount at mount, mount::WORDS, aligned 4 {
        state: Word<MountState> = STATE;
        /// The mounted directory, and the one that it hides.
        root: Word<OrZero<InodeId>> = ROOT;
        covered: Word<OrZero<InodeId>> = COVERED;
        /// The name that leads to `root` instead of `covered`.
        name: Word<OrZero<EntryId>> = NAME;
        /// Pages in use, and how many there may be.
        pages: Word<u32> = PAGES;
        limit: Word<u32> = LIMIT;
        /// Not 0 when its pages count only here: it has the system's own files.
        own_room: Word<u32> = OWN_ROOM;
    }
}
const _: () = assert!(head::MOUNTS + VolumeId::MOST * mount::WORDS <= head::LOADS);
impl VolumeId {
    #[inline(always)]
    pub fn row(self) -> &'static Mount {
        // SAFETY: the head has `MAX_VOLUMES` rows there, as checked above, and the number of a volume is below that.
        unsafe { row_at(at::head() + head::MOUNTS, self.index()) }
    }
    /// The volumes that somebody uses, beside the first.
    #[inline(always)]
    #[expect(
        clippy::disallowed_methods,
        reason = "each one is behind the one before"
    )]
    pub fn used() -> impl Iterator<Item = VolumeId> {
        const { assert!(store::FIRST_VOLUME == 0) };
        let first = VolumeId::used_behind(VolumeId::at(0));
        successors(first, |volume| VolumeId::used_behind(*volume))
    }
    /// The next one in use. The compiler writes a search through so few rows out in full, so there is only this one.
    #[inline(never)]
    fn used_behind(last: VolumeId) -> Option<VolumeId> {
        (last.index() + 1..VolumeId::MOST)
            .map(VolumeId::at)
            .find(|volume| !volume.row().state().is(MountState::Free))
    }
    /// The one whose names are computed, which is `/proc`, and its root. There is at most one.
    #[inline(always)]
    pub fn computed() -> Option<(VolumeId, InodeId)> {
        VolumeId::find_computed().unpack()
    }
    #[inline(never)]
    fn find_computed() -> Packed<Option<(VolumeId, InodeId)>> {
        Packed::new(VolumeId::used().find_map(|volume| {
            let root = volume.row().root().get()?;
            let is_computed = root.row().mode().get().has(mode_flag::NAMES_COMPUTED);
            is_computed.then_some((volume, root))
        }))
    }
}
