//! Count both the holes in the range and the maps needed to reach them.
//! Keep the two counts separate because a saved file pays only for data.
use crate::inodes::has_disk_worker;
use crate::pages::{
    DOUBLE, Halt, after_a_save, first_of_map, is_memory_spent, maps_left, may_have_more,
    missing_map, pages_left, word_of,
};
use abi::Refusal;
use abi::layout::{Errno, store};
use ground::edit::Edit;
use ground::tables::store::{Inode, Place, head};

#[derive(Clone, Copy, Default)]
pub(super) struct Space {
    pub pages: u32,
    pub maps: u32,
}

impl Space {
    #[inline(always)]
    pub fn unpack(value: u64) -> Self {
        Self {
            pages: value as u32,
            maps: (value >> u32::BITS) as u32,
        }
    }
    #[inline(always)]
    pub fn pack(self) -> u64 {
        (u64::from(self.maps) << u32::BITS) | u64::from(self.pages)
    }

    /// Walk backwards, skipping a whole missing map at once. An absent
    /// outer map counts once, at the highest page of the request.
    #[inline(always)]
    pub fn count(
        &mut self,
        row: &'static Inode,
        first: u32,
        mut until: u32,
        end: u32,
    ) -> Result<u32, Halt> {
        if until == end && end > DOUBLE && row.double().is(Place::Hole) {
            self.maps += 1;
        }
        for _ in 0..store::STEP_LOOKS {
            if until <= first {
                break;
            }
            let index = until - 1;
            if let Some(word) = word_of(row, index) {
                self.pages += u32::from(word.is(Place::Hole));
                until = index;
                continue;
            }
            if missing_map(row, index).is_some() {
                return Err(Halt::Cold(index));
            }
            let from = first.max(first_of_map(index));
            self.pages += until - from;
            self.maps += 1;
            until = from;
        }
        Ok(until)
    }

    /// A saved file pays only for data. Without a disk Worker, maps
    /// and data must also fit in the cache together.
    #[inline(always)]
    pub fn available(volume: i32) -> Self {
        let mut pages = pages_left(volume);
        if !has_disk_worker() {
            pages = pages.min(head().pages_left().get());
        }
        let maps = if volume == store::FIRST_VOLUME {
            i32::MAX
        } else {
            maps_left()
        };
        Self {
            pages: pages.max(0) as u32,
            maps: maps.max(0) as u32,
        }
    }

    #[inline(always)]
    fn charge(self, volume: i32) -> u32 {
        if volume == store::FIRST_VOLUME && has_disk_worker() {
            return self.pages;
        }
        self.pages + self.maps
    }

    #[inline(always)]
    pub fn fits(self, volume: i32, room: Self) -> bool {
        self.maps <= room.maps && self.charge(volume) <= room.pages
    }

    /// Recheck the live budget under the lock, including after a pending
    /// last close has freed pages since the count began.
    #[inline(never)]
    pub fn check(self, edit: Edit, volume: i32) -> Result<(), Refusal> {
        let room = Self::available(volume);
        if self.fits(volume, room) {
            return Ok(());
        }
        let pages = self.charge(volume) as i32;
        if self.maps <= room.maps
            && is_memory_spent(volume, pages - 1)
            && may_have_more(volume, pages - 1)
        {
            return Err(after_a_save(edit));
        }
        Err(Errno::ENOSPC.into())
    }
}
