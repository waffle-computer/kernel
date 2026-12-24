//! Pieces of the shared memory that hold bytes: names, paths, and what programs read and write. No undo puts them back, so a call
//! writes only where nobody looks yet.
use core::arch::wasm32::v128;
use core::cell::UnsafeCell;
use core::intrinsics::{unaligned_volatile_load, unaligned_volatile_store};

/// So many bytes and more are in the memory behind every piece. A load may go that far over the end, and whoever makes it does not
/// use what is there.
const BEHIND: u32 = 64;

/// Some bytes of the shared memory. Every access is volatile, as those of a [`Word`](crate::word::Word), and for the same reason:
/// somebody else may write them at that moment. A place in it is a distance from its start. One that is outside ends the call as a trap does,
/// and the change is taken back.
#[repr(transparent)]
pub struct Bytes([UnsafeCell<u8>]);

impl Bytes {
    /// # Safety
    ///
    /// The caller must ensure that `bytes` bytes from `at` on are in the memory of the tables, that `at` is not 0, and that
    /// `BEHIND` more bytes follow them there.
    #[inline(always)]
    pub(crate) unsafe fn at(at: u32, bytes: u32) -> &'static Bytes {
        let place = core::ptr::slice_from_raw_parts(at as *const UnsafeCell<u8>, bytes as usize);
        // SAFETY: `Bytes` has the layout of the slice. By the contract of this function all of it is in the memory, which never
        // shrinks. A byte has no alignment, any bits are a value, and all of them are in cells, so others may write them.
        unsafe { &*(place as *const Bytes) }
    }
    #[inline(always)]
    pub fn len(&self) -> u32 {
        self.0.len() as u32
    }
    #[inline(always)]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    /// Its place in the memory.
    #[inline(always)]
    pub fn place(&self) -> u32 {
        self.start() as u32
    }
    #[inline(always)]
    fn start(&self) -> *mut u8 {
        self.0.as_ptr().cast_mut().cast()
    }
    /// The address of `bytes` bytes at `from`, all of them inside.
    #[inline(always)]
    fn inside(&self, from: u32, bytes: u32) -> *mut u8 {
        if from > self.len() || bytes > self.len() - from {
            crate::trap();
        }
        // SAFETY: `from` is at most the length, so the sum stays inside the piece or at its end.
        unsafe { self.start().add(from as usize) }
    }
    /// The address for a load that begins inside and may end up to `BEHIND` bytes after the end.
    #[inline(always)]
    fn near(&self, from: u32) -> *const u8 {
        self.inside(from, 0)
    }
    /// `bytes` of them from `from` on.
    #[inline(always)]
    pub fn part(&self, from: u32, bytes: u32) -> &Bytes {
        let at = self.inside(from, bytes) as u32;
        // SAFETY: `inside` has looked that they are all in this piece. What follows is the rest of it, and `BEHIND` bytes.
        unsafe { Bytes::at(at, bytes) }
    }

    // Loads. Each may see what somebody else is just writing.

    #[inline(always)]
    pub fn byte(&self, from: u32) -> u8 {
        // SAFETY: the byte is in the memory, because `near` allows more than one after the end.
        unsafe { self.near(from).read_volatile() }
    }
    #[inline(always)]
    pub fn word(&self, from: u32) -> u32 {
        const { assert!(size_of::<u32>() as u32 <= BEHIND) };
        // SAFETY: four bytes from `near` are in the memory. Any bits are a number, and the load needs no alignment.
        unsafe { unaligned_volatile_load(self.near(from).cast::<u32>()) }
    }
    #[inline(always)]
    pub fn long(&self, from: u32) -> u64 {
        const { assert!(size_of::<u64>() as u32 <= BEHIND) };
        // SAFETY: as in `word`, with eight bytes.
        unsafe { unaligned_volatile_load(self.near(from).cast::<u64>()) }
    }
    #[inline(always)]
    pub fn vector(&self, from: u32) -> v128 {
        const { assert!(size_of::<v128>() as u32 <= BEHIND) };
        // SAFETY: as in `word`, with sixteen bytes.
        unsafe { unaligned_volatile_load(self.near(from).cast::<v128>()) }
    }
    /// The last one to three bytes from `from` on, with zeros above them.
    #[inline(always)]
    pub fn last_word(&self, from: u32) -> u32 {
        self.word(from) & ((1 << (8 * (self.len() - from))) - 1)
    }

    // Stores. All of what they write is inside.

    #[inline(always)]
    pub fn put_byte(&self, to: u32, value: u8) {
        // SAFETY: the byte is inside, and in a cell.
        unsafe { self.inside(to, 1).write_volatile(value) }
    }
    #[inline(always)]
    pub fn put_word(&self, to: u32, value: u32) {
        // SAFETY: the four bytes are inside, in cells, and the store needs no alignment.
        unsafe {
            unaligned_volatile_store(
                self.inside(to, size_of::<u32>() as u32).cast::<u32>(),
                value,
            )
        }
    }
    #[inline(always)]
    pub fn put_long(&self, to: u32, value: u64) {
        // SAFETY: the eight bytes are inside, in cells, and the store needs no alignment.
        unsafe {
            unaligned_volatile_store(
                self.inside(to, size_of::<u64>() as u32).cast::<u64>(),
                value,
            )
        }
    }
    #[inline(always)]
    pub fn put_vector(&self, to: u32, value: v128) {
        // SAFETY: as in `put_long`, with sixteen bytes.
        unsafe {
            unaligned_volatile_store(
                self.inside(to, size_of::<v128>() as u32).cast::<v128>(),
                value,
            )
        }
    }
    /// Copies all of `from` to the start of this one. Not moved past any other access, as a copy that the compiler sees could be.
    #[inline(always)]
    pub fn take(&self, from: &Bytes) {
        let (to, from, bytes) = (self.inside(0, from.len()), from.start(), from.len());
        // SAFETY: both pieces are in the memory with all of their bytes, and `memory.copy` allows that they overlap. It leaves the
        // operand stack as it was.
        unsafe {
            core::arch::asm!("local.get {}", "local.get {}", "local.get {}", "memory.copy 0, 0", in(local) to, in(local) from, in(local) bytes, options(nostack))
        };
    }
    /// The same for a few bytes that no other Worker looks at. The compiler may make it a loop, or put it elsewhere. Only for
    /// `area`, because nobody else has such bytes.
    #[inline(always)]
    pub(crate) fn take_quietly(&self, from: &Bytes) {
        let to = self.inside(0, from.len());
        // SAFETY: both pieces are in the memory with all of their bytes. `copy` allows that they overlap.
        unsafe { core::ptr::copy(from.start(), to, from.len() as usize) };
    }
    /// Makes all of them zero.
    #[inline(always)]
    pub fn clear(&self) {
        let (to, bytes) = (self.start(), self.len());
        // SAFETY: all of this piece is in the memory and in cells. It leaves the operand stack as it was.
        unsafe {
            core::arch::asm!("local.get {}", "i32.const 0", "local.get {}", "memory.fill 0", in(local) to, in(local) bytes, options(nostack))
        };
    }
}
