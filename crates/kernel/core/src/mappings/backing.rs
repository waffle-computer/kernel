//! Pages behind the bytes that a longer file shows its writable copies. They
//! are charged before the length changes. A read-only copy keeps its holes.
use super::access;
use crate::inodes::{Times, dirty_inode};
use crate::memory_files::Space;
use crate::pages::{
    DIRECT, DOUBLE, Extent, Halt, LARGEST, Spared, first_of_map, missing_map, note_reserved,
    page_index, page_to_write, pages_of, place_of, small_step, word_of,
};
use abi::Refusal;
use abi::layout::store;
use ground::edit::Edit;
use ground::ids::InodeId;
use ground::lock::Quiet;
use ground::packed::Packed;
use ground::tables::store::{Inode, PAGE_BYTES, PAGE_WORDS, Place};

const _: () = assert!(store::WRITE_PAGES <= u64::BITS as i32);

/// The bytes that a change of size is about to show.
#[derive(Clone, Copy)]
pub(super) struct Exposed {
    pub inode: InodeId,
    pub from: u64,
    pub end: u64,
}

/// How many pages and pages of the map are missing. Both are in one word: there
/// is no stack in memory, and the answer has to fit into a register.
#[derive(Clone, Copy)]
pub(super) struct Missing(u32);
const MAPS_AT: u32 = 21;
const _: () = assert!(LARGEST / (PAGE_BYTES as f64) < (1 << MAPS_AT) as f64);
// One for each entry of the outer map, that one, and the first.
const _: () = assert!(PAGE_WORDS + 2 < 1 << (u32::BITS - MAPS_AT));

impl Missing {
    #[inline(always)]
    fn of(space: Space) -> Missing {
        Missing(space.maps << MAPS_AT | space.pages)
    }
    #[inline(always)]
    fn space(self) -> Space {
        Space {
            pages: self.pages(),
            maps: self.0 >> MAPS_AT,
        }
    }
    #[inline(always)]
    fn pages(self) -> u32 {
        self.0 & ((1 << MAPS_AT) - 1)
    }
    #[inline(always)]
    pub fn is_nothing(self) -> bool {
        self.0 == 0
    }
}

#[derive(Clone, Copy, Default)]
struct Count {
    space: Space,
    leaf: Option<u32>,
}
impl Count {
    #[inline(always)]
    fn add(&mut self, row: &'static Inode, index: u32) -> Result<(), Halt> {
        match word_of(row, index) {
            Some(word) if !word.is(Place::Hole) => return Ok(()),
            Some(_) => {}
            None if missing_map(row, index).is_some() => return Err(Halt::Cold(index)),
            None => self.add_maps(row, index),
        }
        self.space.pages += 1;
        Ok(())
    }

    /// Two parts can need the same page of the map. It is charged once.
    #[inline(always)]
    fn add_maps(&mut self, row: &Inode, index: u32) {
        let leaf = first_of_map(index);
        if self.leaf == Some(leaf) {
            return;
        }
        let had_outer = self.leaf.is_some_and(|before| before >= DOUBLE);
        self.leaf = Some(leaf);
        self.space.maps +=
            1 + u32::from(leaf >= DOUBLE && !had_outer && row.double().is(Place::Hole));
    }
}

#[inline(never)]
fn count(quiet: Quiet, inode: InodeId, from: u64, end: u64) -> Packed<Result<Missing, Halt>> {
    Packed::new(count_all(quiet, Exposed { inode, from, end }))
}
#[inline(always)]
fn count_all(quiet: Quiet, exposed: Exposed) -> Result<Missing, Halt> {
    let row = exposed.inode.row();
    let mut count = Count::default();
    let mut at = exposed.from;
    while let Some((first, until)) = exposed.covered(quiet, &mut at)? {
        for index in first..until {
            count.add(row, index)?;
        }
    }
    Ok(Missing::of(count.space))
}

impl Exposed {
    /// The pages of the next writable part, looking from byte `at` on.
    #[inline(always)]
    fn covered(self, quiet: Quiet, at: &mut u64) -> Result<Option<(u32, u32)>, Refusal> {
        while let Some(part) = access::first(quiet, self.inode, *at, self.end)? {
            let from = part.start.max(*at);
            *at = part.end;
            if part.is_writable(quiet) {
                let end = part.end.min(self.end);
                return Ok(Some((page_index(from as f64), pages_of(end as f64))));
            }
        }
        Ok(None)
    }

    #[inline(always)]
    pub fn missing(self, quiet: Quiet) -> Result<Missing, Halt> {
        count(quiet, self.inode, self.from, self.end).unpack()
    }

    /// Adds the next pages that are missing. Answers whether there were any. A
    /// refusal takes all of the batch back with the edit.
    #[inline(always)]
    pub fn reserve(self, edit: Edit, ms: f64) -> Result<bool, Halt> {
        let missing = self.missing(edit.quiet())?;
        if missing.is_nothing() {
            return Ok(false);
        }
        let row = self.inode.row();
        // The count and the room are of this moment, so a refusal is true even
        // while others write.
        missing.space().check(edit, row.volume().get())?;
        edit.open(self.inode);
        note_reserved(edit, row);
        self.back_batch(edit)?;
        // An undo of somebody else must not take what this one counts on.
        edit.set(row.contents(), Times::take(edit.quiet(), ms).latest);
        dirty_inode(edit, self.inode);
        Ok(true)
    }

    /// Begins at the first hole, and makes pages of at most one leaf map.
    #[inline(always)]
    fn back_batch(self, edit: Edit) -> Result<(), Halt> {
        let spared = Spared::by(edit, small_step());
        let mut limit = None;
        let mut at = self.from;
        while let Some((first, until)) = self.covered(edit.quiet(), &mut at)? {
            for index in first..until {
                if limit.is_some_and(|limit| index >= limit) {
                    return Ok(());
                }
                if back(edit, self.inode, index, spared)? && limit.is_none() {
                    limit = Some(end_of_batch(index));
                }
            }
        }
        Ok(())
    }
}

/// Whether the page at `index` was a hole and has zeros now. One that is only
/// on disk is charged already and may stay there.
#[inline(always)]
pub(super) fn back(edit: Edit, inode: InodeId, index: u32, spared: Spared) -> Result<bool, Halt> {
    const ZERO: Extent = Extent {
        is_alone: false,
        keeps_some: true,
    };
    if missing_map(inode.row(), index).is_some() {
        return Err(Halt::Cold(index));
    }
    if place_of(inode.row(), index) != Place::Hole {
        return Ok(false);
    }
    page_to_write(edit, inode, index, ZERO, spared).unpack()?;
    Ok(true)
}

#[inline(always)]
fn end_of_batch(first: u32) -> u32 {
    let leaf = if first < DIRECT {
        DIRECT
    } else {
        first_of_map(first)
    };
    (first + small_step().max(1)).min(leaf + PAGE_WORDS)
}
