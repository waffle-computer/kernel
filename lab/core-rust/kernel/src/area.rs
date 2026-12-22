//! What one Worker's instance has to itself in the shared memory: the paths it is working on, results on their way out, and
//! the paths it remembers. No other Worker reads or writes it, and no program can reach it.
use crate::layout::{area, head, store};
use crate::table::*;

pub const LONGEST_PATH: u32 = area::LONGEST_PATH;

#[derive(Clone, Copy)]
pub struct Area(At);
impl Area {
    #[inline(always)]
    pub fn of(worker: u32) -> Area {
        Area(area::START + (worker & (area::COUNT - 1)) * area::BYTES)
    }
    /// Results that do not fit into one register, for the function in front of the call to load and return.
    #[inline(always)]
    pub fn out(self) -> At {
        self.0 + area::OUT
    }
    #[inline(always)]
    pub fn path(self) -> At {
        self.0 + area::PATHS
    }
    /// The buffer that does not hold the path at `at`.
    #[inline(always)]
    pub fn other_path(self, at: At) -> At {
        let first = self.path();
        if at < first + area::PATH_ROOM { first + area::PATH_ROOM } else { first }
    }
    /// Room for one name.
    #[inline(always)]
    pub fn name(self) -> At {
        self.0 + area::NAME
    }
    #[inline(always)]
    pub fn remembered(self, index: u32) -> At {
        self.0 + area::KEPT + index * area::KEPT_BYTES
    }
    /// Plain loads before this are done before the atomic loads after it, also on ARM. A store to a word that only this Worker
    /// writes does that, and costs less than a fence on x86.
    #[inline(always)]
    pub fn settle_loads(self) {
        crate::table::store(self.fence(), 0);
    }
    /// The word that is written for that.
    #[inline(always)]
    pub fn fence(self) -> At {
        self.0 + area::FENCE
    }
}
const _: () = assert!(area::COUNT.is_power_of_two());

const PAGE_BYTES: u32 = 4096;
/// Where a page's bytes begin, or nothing for a number that cannot be right.
pub fn page_data(page: i32) -> Option<At> {
    let known = page > 0 && page < get(store::START + head::PAGE_HIGH);
    known.then(|| store::START + get(store::START + head::PAGE_AT) as u32 * 4 + page as u32 * PAGE_BYTES)
}
