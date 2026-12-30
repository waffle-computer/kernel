//! The guest gives the bridge addresses, never row numbers. Between trusted
//! callers references are one-based, as in the tables. Zero means absent.
use crate::layout::group;
use crate::{Answer, Reply};

pub const PAGE: u32 = group::PAGE_BYTES as u32;
pub const PIECE: u32 = 16 * 1024;
pub const INITIAL_TURN: u32 = 2;

crate::numbered! { Operation
    Map = 1,
    Remap = 2,
    Protect = 3,
    Unmap = 4,
    Sync = 5,
}
crate::numbered! { Work
    Prepare = 1,
    Exchange = 2,
    Sync = 3,
    Sweep = 4,
    Wait = 5,
}
crate::numbered! { PartState
    None = 0,
    Asked = 1,
    Ready = 2,
    Full = 3,
    Leaving = 4,
    Refused = 5,
}
crate::numbered! { Turn
    In = 1,
    Out = 2,
    Renew = 3,
    Start = 4,
    Torn = 5,
}
crate::numbered! { InTurn
    Out = 0,
    Even = 1,
    Odd = 2,
}
crate::numbered! { Busy
    Take = 1,
    Release = 2,
    Check = 3,
}
crate::numbered! { Buffer
    Share = 1,
    Ready = 2,
    Refuse = 3,
    Drop = 4,
    Free = 5,
}
crate::numbered! { Pages
    Load = 1,
    Save = 2,
    Reserve = 3,
}

pub mod protection {
    pub const PROT_READ: u32 = 1;
    pub const PROT_WRITE: u32 = 2;
}
pub mod flags {
    pub const FILLED: u32 = 1;
    pub const WRITABLE: u32 = 2;
    pub const MAY_WRITE: u32 = 4;
    /// Marks the end of one contiguous allocation in the memory list.
    pub const LAST: u32 = 8;
    /// A change owns this allocation until finish or recovery.
    pub const CHANGING: u32 = 16;
}
/// Offsets in the caller's stage. Capture them before the first suspension.
pub mod result {
    const SLOT: u32 = size_of::<u64>() as u32;
    pub const BYTES: u32 = 0;
    pub const BIAS: u32 = BYTES + SLOT;
    pub const BASE: u32 = BIAS + SLOT;
    pub const SHADOW: u32 = BASE + SLOT;
    pub const RELEASED: u32 = SHADOW + SLOT;
    pub const PREVIOUS: u32 = RELEASED + SLOT;
    pub const OUT_BYTES: u32 = 5 * size_of::<u32>() as u32;
}

pub type Begin = extern "C" fn(u32, i32, i32, i64, u32, u32, u32, u32, u32, u32, u32) -> Answer;
pub type Fill = extern "C" fn(u32, u32) -> Answer;
pub type Finish = extern "C" fn(u32, u32, u32, i32, u32, bool) -> Answer;
pub type Retire = extern "C" fn(u32, u32, bool) -> Answer;
pub type MappingWork = extern "C" fn(u32, Work, u32, u32, u32) -> i32;
pub type MappingWait = extern "C" fn(u32, u32) -> Reply;
pub type MappingTurn = extern "C" fn(u32, i32, u32) -> Answer;
pub type Find = extern "C" fn(u32, u32, u32) -> Answer;
pub type Next = extern "C" fn(u32, u32) -> Answer;
pub type MappingCopy = extern "C" fn(u32, u32) -> Answer;
pub type MappingSplit = extern "C" fn(u32, u32) -> Answer;
pub type MappingBusy = extern "C" fn(u32, u32, i32) -> Answer;
pub type Exchange = extern "C" fn(u32, u32, u64, u32, bool) -> Answer;
pub type Part = extern "C" fn(u32, u32) -> Answer;
pub type MappingBuffer = extern "C" fn(u32, u32, i32, u32) -> Answer;
pub type MappingPages = extern "C" fn(u32, u32, i32, u32, u32, u64) -> Answer;
pub type Visit = extern "C" fn(u32, i32, i64, u32, bool) -> Answer;
