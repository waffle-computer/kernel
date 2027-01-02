//! Results of a partial fd_allocate on the Worker's stage. The bridge keeps them
//! in registers before giving another call a turn on that Worker.
pub const NEEDED: u32 = 0;
pub const CONTENTS: u32 = NEEDED + size_of::<u64>() as u32;
pub const ADDED: u32 = CONTENTS + size_of::<u64>() as u32;
pub const NEW_MAPS: u32 = ADDED + size_of::<u64>() as u32;
pub const LOSSES: u32 = NEW_MAPS + size_of::<u64>() as u32;
pub const AVAILABLE: u32 = LOSSES + size_of::<u64>() as u32;
