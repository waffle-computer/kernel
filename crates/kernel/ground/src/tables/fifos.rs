//! FIFOs: pipes that have a name in the store.
use super::files::WaitList;
use crate::abi::layout::{feature, fifo};
use crate::ids::{FifoId, InodeId, PipeId};
use crate::rows::{row, row_at};
use crate::word::{OrZero, Word};

const WORD: u32 = 4;

row! {
    /// A FIFO that somebody has open.
    Fifo at fifo, fifo::WORDS, aligned 4 {
        /// Its name, or nothing in a free row.
        inode: Word<OrZero<InodeId>> = INODE;
        /// Where its bytes are, for as long as somebody has it open.
        pipe: Word<PipeId> = PIPE;
        /// How often it was opened to read, and how often to write. Both go around, and go on when the row is free.
        reader_opens: Word<u32> = READER_OPENS;
        writer_opens: Word<u32> = WRITER_OPENS;
        /// Who has opened one end and waits for somebody to open the other.
        want_reader: WaitList = WANT_READER;
        want_writer: WaitList = WANT_WRITER;
    }
}
impl FifoId {
    #[inline(always)]
    pub fn row(self) -> &'static Fifo {
        // SAFETY: every memory has `MAX_FIFOS` rows there, and the number of a FIFO is below that.
        unsafe { row_at(feature::FIFO_BASE as u32 * WORD, self.index()) }
    }
}
