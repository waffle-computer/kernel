//! The part view of a memory object and the copies held by guest memories.
use crate::abi::layout::{memory_map, memory_part, region};
use crate::abi::mappings::PartState;
use crate::abi::stored::Stored;
use crate::free::{Fresh, HasState, Table, Unread};
use crate::ids::{MemoryId, MemoryMapId, MemoryObjectId};
use crate::rows::{row, row_at};
use crate::word::{OrZero, Word};

const WORD: u32 = size_of::<u32>() as u32;

row! {
    MemoryPart at memory_part, memory_part::WORDS, aligned 8 {
        of_file: Word<OrZero<MemoryObjectId>> = OF_FILE;
        /// Offset and length in 16 KiB pieces.
        from: Word<u32> = FROM;
        pieces: Word<u32> = PIECES;
        next_of_file: Word<OrZero<MemoryObjectId>> = NEXT_OF_FILE;
        maps: Word<OrZero<MemoryMapId>> = MAPS;
        state: Word<PartState> = STATE;
        known: [Word<u32>; 3] = KNOWN;
        filled: Word<u32> = FILLED;
        busy: Word<i32> = BUSY;
        brings: Word<u64> = BRINGS;
        saved: Word<u64> = SAVED;
    }
}
impl MemoryObjectId {
    /// Check the shared kind through the file view before following part links.
    #[inline(always)]
    pub fn part(self) -> &'static MemoryPart {
        const START: u32 = region::MEMORY_OBJECT_BASE as u32 * WORD;
        const { assert!(memory_part::WORDS == region::MEMORY_OBJECT_WORDS as u32 * WORD) };
        const { assert!(START.is_multiple_of(align_of::<MemoryPart>() as u32)) };
        // SAFETY: the object pool has MOST rows at this aligned base. The id is below MOST.
        unsafe { row_at(START, self.index()) }
    }
}
impl Fresh<MemoryObjectId> {
    #[inline(always)]
    pub fn part_field<T: Stored>(
        self,
        of: impl FnOnce(&'static MemoryPart) -> &'static Word<T>,
    ) -> Unread<T> {
        Unread::of(of(self.id().part()))
    }
}

row! {
    MemoryMap at memory_map, memory_map::WORDS, aligned 8 {
        part: Word<OrZero<MemoryObjectId>> = PART;
        memory: Word<OrZero<MemoryId>> = MEMORY;
        address: Word<u32> = ADDRESS;
        twin: Word<u32> = TWIN;
        next_of_part: Word<OrZero<MemoryMapId>> = NEXT_OF_PART;
        next_of_memory: Word<OrZero<MemoryMapId>> = NEXT_OF_MEMORY;
        count: Word<u32> = COUNT;
        flags: Word<u32> = FLAGS;
        seen: Word<u64> = SEEN;
        brought: Word<u32> = BROUGHT;
    }
}
impl Table for MemoryMapId {
    type Row = MemoryMap;
    #[inline(always)]
    fn row(self) -> &'static MemoryMap {
        const START: u32 = region::MEMORY_MAP_BASE as u32 * WORD;
        const { assert!(memory_map::WORDS == region::MEMORY_MAP_WORDS as u32 * WORD) };
        const { assert!(START.is_multiple_of(align_of::<MemoryMap>() as u32)) };
        // SAFETY: the map pool has MOST rows at this aligned base. The id is below MOST.
        unsafe { row_at(START, self.index()) }
    }
}
impl HasState for MemoryMapId {
    #[inline(always)]
    fn is_free(self) -> bool {
        self.row().part().is(None)
    }
}
