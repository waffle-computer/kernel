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
    pub data: u32,
    pub maps: u32,
}

impl Space {
    #[inline(always)]
    pub fn unpack(value: u64) -> Self {
        Self {
            data: value as u32,
            maps: (value >> u32::BITS) as u32,
        }
    }
    #[inline(always)]
    pub fn pack(self) -> u64 {
        (u64::from(self.maps) << u32::BITS) | u64::from(self.data)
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
                self.data += u32::from(word.is(Place::Hole));
                until = index;
                continue;
            }
            if missing_map(row, index).is_some() {
                return Err(Halt::Cold(index));
            }
            let from = first.max(first_of_map(index));
            self.data += until - from;
            self.maps += 1;
            until = from;
        }
        Ok(until)
    }

    /// Check again between batches. Other files can use up the room the
    /// first count found, even when this file hasn't changed.
    #[inline(never)]
    pub fn check(self, edit: Edit, volume: i32) -> Result<(), Refusal> {
        let total = (self.data + self.maps) as i32;
        if !has_disk_worker() && total > head().pages_left().get() {
            return Err(Errno::ENOSPC.into());
        }
        let mut pages = self.data as i32;
        if volume != store::FIRST_VOLUME {
            if self.maps as i32 > maps_left() {
                return Err(Errno::ENOSPC.into());
            }
            pages = total;
        }
        if pages == 0 || pages <= pages_left(volume) {
            return Ok(());
        }
        if is_memory_spent(volume, pages - 1) && may_have_more(volume, pages - 1) {
            return Err(after_a_save(edit));
        }
        Err(Errno::ENOSPC.into())
    }
}
