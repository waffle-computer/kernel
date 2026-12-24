//! How a row of a table becomes a type with a function for each field. The tables themselves are in `tables/`.
use crate::abi::stored::Stored;
use crate::bytes::Bytes;
use crate::word::{Hint, Own, Word};

/// What a field of a row can be: something that any bits are a value of, and that is reached only through cells.
///
/// # Safety
///
/// Implementors must ensure that every pattern of bits is a valid value of the type, and that all of its bytes are in an
/// `UnsafeCell` which is only accessed as [`Word`] does it.
pub unsafe trait Field {}
// SAFETY: a word is one `UnsafeCell` of a number.
unsafe impl<T: Stored> Field for Word<T> {}
// SAFETY: the same word, which only one Worker uses.
unsafe impl<T: Stored> Field for Own<T> {}
// SAFETY: the same word, which is right whatever it says.
unsafe impl<T: Stored> Field for Hint<T> {}
// SAFETY: nothing but fields, without anything between them.
unsafe impl<T: Field, const COUNT: usize> Field for [T; COUNT] {}

/// Makes the type of a row. `$at` is the module of `layout` with the places of the fields. Two fields may share a place, when a
/// row of one kind has the first and a row of another kind the second. The length has to be a multiple of `$align`.
macro_rules! row {
    ($(#[$about:meta])* $Row:ident at $at:ident, $bytes:expr, aligned $align:literal {
        $($(#[$what:meta])* $field:ident: $Type:ty = $PLACE:ident;)+
    }) => {
        $(#[$about])*
        #[repr(C, align($align))]
        pub struct $Row([core::cell::UnsafeCell<u8>; $bytes as usize]);
        // Else the rows would be further apart here than in TypeScript.
        const _: () = assert!(size_of::<$Row>() == $bytes as usize);
        impl $Row {$(
            $(#[$what])*
            #[inline(always)]
            pub fn $field(&self) -> &$Type {
                const {
                    assert!($at::$PLACE as usize + size_of::<$Type>() <= size_of::<$Row>());
                    assert!($at::$PLACE as usize % align_of::<$Type>() == 0 && align_of::<$Type>() <= $align);
                };
                // SAFETY: both are checked above, and a row is aligned at least as well as each of its fields.
                unsafe { $crate::rows::field(&self.0, $at::$PLACE) }
            }
        )+}
        // SAFETY: a row is nothing but cells of bytes.
        unsafe impl $crate::rows::Field for $Row {}
    };
}
pub(crate) use row;

/// The field at `place`, for [`row!`].
///
/// # Safety
///
/// The caller must ensure that all of a `T` at `place` is inside the row, and aligned.
#[inline(always)]
pub(crate) unsafe fn field<T: Field, const BYTES: usize>(
    row: &[core::cell::UnsafeCell<u8>; BYTES],
    place: u32,
) -> &T {
    // SAFETY: by the contract of this function the field is inside the row and aligned. By the contract of `Field`, any bits are
    // a value, and all of them are in cells, as the row's own are. It lives as long as the row.
    unsafe { &*row.as_ptr().add(place as usize).cast::<T>() }
}

/// The row of a table that begins at `first`.
///
/// # Safety
///
/// The caller must ensure that `first` is not 0 and aligned for `T`, and that the tables have at least `index + 1` rows of this
/// type from there on.
#[inline(always)]
pub(crate) unsafe fn row_at<T: Field>(first: u32, index: u32) -> &'static T {
    // SAFETY: by the contract of this function the row is in the memory, which never shrinks. By the contract of `Field` any
    // bits are a value, and others may change them.
    unsafe { &*(first as *const T).add(index as usize) }
}

/// One of several fields that follow each other. The number is cut to how many there are.
pub trait Cut<T> {
    fn at(&self, index: u32) -> &T;
}
impl<T, const COUNT: usize> Cut<T> for [T; COUNT] {
    #[inline(always)]
    fn at(&self, index: u32) -> &T {
        const { assert!(COUNT.is_power_of_two()) };
        // SAFETY: a number that is cut with `COUNT - 1` is below `COUNT`.
        unsafe { self.get_unchecked(index as usize & (COUNT - 1)) }
    }
}
/// The bytes of a row from `from` on.
#[inline(always)]
pub(crate) fn piece<T: Field>(row: &T, from: u32, bytes: u32) -> &Bytes {
    let size = size_of::<T>() as u32;
    if from > size || bytes > size - from {
        crate::trap();
    }
    // SAFETY: by the check these bytes are in the row, which is in the memory, so the sum stays below its end. A reference is
    // never at 0. Behind the last table are the areas of the Workers, so more than enough follow.
    unsafe { Bytes::at(core::ptr::from_ref(row) as u32 + from, bytes) }
}
