//! What is mounted. The name of a directory that a volume hides leads to the volume's root, so a walk needs nothing from here.
use crate::abi::layout::{MountState, head, mode_flag, mount, store};
use crate::at;
use crate::ids::{EntryId, InodeId, VolumeId};
use crate::rows::{row, row_at};
use crate::word::{OrZero, Word};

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
    pub fn used() -> impl Iterator<Item = VolumeId> {
        const { assert!(store::FIRST_VOLUME == 0) };
        VolumeId::first(VolumeId::MOST)
            .skip(1)
            .filter(|volume| !volume.row().state().is(MountState::Free))
    }
    /// The one whose names are computed: `/proc`. There is at most one.
    #[inline(always)]
    pub fn computed() -> Option<(VolumeId, InodeId)> {
        VolumeId::used().find_map(|volume| {
            let root = volume.row().root().get()?;
            let is_computed = root.row().mode().get().has(mode_flag::NAMES_COMPUTED);
            is_computed.then_some((volume, root))
        })
    }
}
