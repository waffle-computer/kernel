//! What `fd_fdstat_get` tells of an open file.
use crate::Small;
use crate::layout::{access, wire};

#[derive(Clone, Copy)]
pub struct FdStat {
    /// Preview 1's number for its type.
    pub kind: i32,
    /// Of the bits in `layout::fd_flag`.
    pub flags: i32,
    /// Of the bits in `layout::access`.
    pub access: i32,
    /// A pipe, a socket or a terminal has no position. `isatty` looks for that.
    pub has_position: bool,
}
const KIND: u32 = 0xff;
const FLAGS_SHIFT: u32 = 8;
const FLAGS: u32 = 0xff;
const ACCESS_SHIFT: u32 = 16;
const ACCESS: u32 = (access::READ | access::WRITE) as u32;
const HAS_POSITION: u32 = 1 << 18;
impl Small for FdStat {
    #[inline(always)]
    fn small(self) -> u32 {
        let position = if self.has_position { HAS_POSITION } else { 0 };
        self.kind as u32
            | (self.flags as u32) << FLAGS_SHIFT
            | (self.access as u32) << ACCESS_SHIFT
            | position
    }
}
impl FdStat {
    /// The other way.
    #[inline(always)]
    pub fn from_small(small: u32) -> FdStat {
        FdStat {
            kind: (small & KIND) as i32,
            flags: (small >> FLAGS_SHIFT & FLAGS) as i32,
            access: (small >> ACCESS_SHIFT & ACCESS) as i32,
            has_position: small & HAS_POSITION != 0,
        }
    }
    /// What libc and older programs look for instead of the access.
    #[inline(always)]
    pub fn rights(self) -> i32 {
        let read = if self.access & access::READ != 0 {
            wire::RIGHT_READ | wire::RIGHT_READDIR
        } else {
            0
        };
        let write = if self.access & access::WRITE != 0 {
            wire::RIGHT_WRITE
        } else {
            0
        };
        let position = if self.has_position {
            0
        } else {
            wire::RIGHTS_OF_POSITION
        };
        wire::RIGHTS_REST & !position | read | write
    }
}
