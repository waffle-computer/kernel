//! The descriptor array of sendmsg and recvmsg. Validate its extent before the
//! stream can move. A retry after waiting has to stage the arguments anew.
use crate::program::Span;
use crate::turns::caller;
use abi::Reply;
use abi::layout::{Errno, message, moved, socket_wire, step};

mod kernel {
    // SAFETY: both imports take only numbers. The kernel bounds the index in its own area.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn offer_file(caller: u32, index: u32, fd: u32);
        pub safe fn received_files(caller: u32) -> u32;
    }
}

const BATCH: u32 = socket_wire::FILES_PER_MESSAGE as u32;
const WORD: u32 = size_of::<u32>() as u32;

/// Address and element count as supplied, before checking the descriptor and
/// the program's spans. The non-inlined common entry passes each pair in one register.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct Array(u64);
impl Array {
    pub const EMPTY: Self = Self(0);

    #[inline(always)]
    pub fn new(at: u32, count: u32) -> Self {
        Self(u64::from(at) | (u64::from(count) << u32::BITS))
    }

    #[inline(always)]
    pub fn parts(self) -> (u32, u32) {
        (self.0 as u32, (self.0 >> u32::BITS) as u32)
    }
}

#[derive(Clone, Copy)]
pub struct Files(Span);
impl Files {
    #[inline(always)]
    pub fn sending(at: u32, count: u32) -> Result<Self, Errno> {
        if count > BATCH {
            return Err(Errno::EINVAL);
        }
        Self::at(at, count).ok_or(Errno::EFAULT)
    }

    #[inline(always)]
    pub fn at(at: u32, count: u32) -> Option<Self> {
        let bytes = count.min(BATCH) * WORD;
        Span::of(if bytes == 0 { 0 } else { at }, bytes).map(Self)
    }

    #[inline(always)]
    fn count(self) -> u32 {
        self.0.bytes() / WORD
    }

    #[inline(always)]
    pub fn is_empty(self) -> bool {
        self.count() == 0
    }

    /// Only the first step that moves bytes carries the files.
    #[inline(always)]
    pub fn offer(self, done: u32) -> u32 {
        if done != 0 {
            return 0;
        }
        let mut list = self.0;
        for index in 0..self.count() {
            kernel::offer_file(caller(), index, list.split_off(WORD).word::<0>());
        }
        self.count() << step::FILES_SHIFT
    }

    #[inline(always)]
    pub fn room(self, flags: i32) -> u32 {
        let closes = if flags & message::CLOEXEC == 0 {
            0
        } else {
            step::CLOEXEC
        };
        closes | (self.count() << step::FILES_SHIFT)
    }

    /// The bytes have already been scattered, so the stage can be reused now.
    #[inline(always)]
    pub fn take(self, last: Reply) -> u32 {
        let has_files = |came: u32| came & moved::END_MESSAGE != 0;
        if !last.result().is_ok_and(has_files) {
            return 0;
        }
        let result = kernel::received_files(caller());
        self.0
            .first((result >> step::FILES_SHIFT) * WORD)
            .fill_from_stage();
        result
    }
}
