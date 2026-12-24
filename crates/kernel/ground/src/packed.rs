//! A value of two registers in one.
//!
//! There is no stack in memory, and a function that is not inlined can return one register only. Most enums fit, such as
//! `Result<(), Refusal>` or `Option<InodeId>`. A `Result` with something in both halves doesn't, so it goes back like this.
use core::marker::PhantomData;
use core::mem::MaybeUninit;

#[derive(Clone, Copy)]
#[repr(transparent)]
#[must_use]
// Safety invariant: the bytes are those of a `T`.
pub struct Packed<T>(MaybeUninit<u64>, PhantomData<T>);
impl<T: Copy> Packed<T> {
    #[inline(always)]
    pub fn new(value: T) -> Packed<T> {
        const { assert!(size_of::<T>() <= size_of::<u64>() && align_of::<T>() <= align_of::<u64>()) };
        let mut bits = MaybeUninit::<u64>::uninit();
        // SAFETY: `bits` is ours, and the check above says that a `T` fits there and is aligned.
        unsafe { bits.as_mut_ptr().cast::<T>().write(value) };
        Packed(bits, PhantomData)
    }
    #[inline(always)]
    pub fn unpack(self) -> T {
        // SAFETY: by the invariant these are the bytes of a `T`, which can be copied. It is aligned, as `new` has checked.
        unsafe { self.0.as_ptr().cast::<T>().read() }
    }
}
