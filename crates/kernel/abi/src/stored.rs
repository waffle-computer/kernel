//! What a word of the tables stands for, and how it is written there.
use crate::Numbered;

/// The numbers that memory can hold. Every pattern of bits is one, so a word can be read whatever it says.
pub trait Bits:
    Copy + PartialEq + sealed::Sealed + Stored<Bits = Self, Read = Self, Written = Self>
{
}
impl Bits for i32 {}
impl Bits for i64 {}
impl Bits for f64 {}
mod sealed {
    pub trait Sealed {}
    impl Sealed for i32 {}
    impl Sealed for i64 {}
    impl Sealed for f64 {}
}

/// What a word stands for. Others write the tables too, so reading one gives `Read`, which has a place for what nobody should
/// have written.
pub trait Stored: 'static {
    type Bits: Bits;
    type Read;
    type Written;
    fn read(bits: Self::Bits) -> Self::Read;
    fn bits(value: Self::Written) -> Self::Bits;
}
/// A state or a kind. A number that none has is `None`.
impl<T: Numbered> Stored for T {
    type Bits = i32;
    type Read = Option<T>;
    type Written = T;
    #[inline(always)]
    fn read(bits: i32) -> Option<T> {
        T::from_number(bits)
    }
    #[inline(always)]
    fn bits(value: T) -> i32 {
        value.number()
    }
}
/// A type that a word holds as it is, or after a change that loses nothing.
#[macro_export]
macro_rules! stored_as {
    ($($Name:ty: $Bits:ty, $read:expr, $bits:expr;)+) => {$(
        impl $crate::stored::Stored for $Name {
            type Bits = $Bits;
            type Read = $Name;
            type Written = $Name;
            #[inline(always)]
            fn read(bits: $Bits) -> $Name {
                $read(bits)
            }
            #[inline(always)]
            fn bits(value: $Name) -> $Bits {
                $bits(value)
            }
        }
    )+};
}
stored_as! {
    i32: i32, |bits| bits, |value| value;
    u32: i32, |bits: i32| bits as u32, |value: u32| value as i32;
    bool: i32, |bits| bits != 0, |value| value as i32;
    i64: i64, |bits| bits, |value| value;
    u64: i64, |bits: i64| bits as u64, |value: u64| value as i64;
    f64: f64, |bits| bits, |value| value;
}
