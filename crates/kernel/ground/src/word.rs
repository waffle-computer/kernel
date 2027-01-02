//! Words of the tables that every Worker shares. A reference to one is made only in this crate, from a row or an area that is in
//! the memory, so reading it is always right. Changing one takes a [`Locked`](crate::lock::Locked) or a
//! [`Marked`](crate::undo::Marked), and everything else says so with [`Word::without_lock`].
use crate::abi::stored::Stored;
use crate::abi::times::Moment;
use core::cell::UnsafeCell;
use core::sync::atomic::{AtomicI32, AtomicI64, AtomicU64, Ordering::SeqCst};

/// One word, or two for a time or a size.
///
/// Every access is volatile or atomic, and any bits are a value. The instances of a module are each on a thread of their own, and
/// JavaScript writes the same words. Wasm says what a plain load gives then: bits that somebody has stored, of two words perhaps
/// one half from each. The callers count on no more, see `docs/shared-memory.md`.
#[repr(transparent)]
pub struct Word<T: Stored>(UnsafeCell<T::Bits>);
impl<T: Stored> Word<T> {
    /// A plain load, as `words[at]` is in TypeScript. Volatile, because the compiler must neither repeat it nor leave it out.
    #[inline(always)]
    pub fn get(&self) -> T::Read {
        T::read(self.bits())
    }
    /// Whether it says exactly this.
    #[inline(always)]
    pub fn is(&self, value: T::Written) -> bool {
        self.bits() == T::bits(value)
    }
    #[inline(always)]
    fn bits(&self) -> T::Bits {
        // SAFETY: a reference is aligned and in the memory, and `Bits` is a number, which any bits are.
        unsafe { self.0.get().read_volatile() }
    }
    #[inline(always)]
    pub(crate) fn put(&self, value: T::Written) {
        self.put_bits(T::bits(value));
    }
    #[inline(always)]
    fn put_bits(&self, bits: T::Bits) {
        // SAFETY: as in `bits`. The cell allows a change through a shared reference, and nobody has another kind.
        unsafe { self.0.get().write_volatile(bits) }
    }
    /// The same word as the number that it holds, so that one function will do for all types.
    #[inline(always)]
    pub(crate) fn plain(&self) -> &Word<T::Bits> {
        // SAFETY: both types are the same `UnsafeCell<T::Bits>`, and each reads any bits.
        unsafe { &*core::ptr::from_ref(self).cast() }
    }
    /// Its place in the memory, in bytes from the start.
    #[inline(always)]
    pub(crate) fn place(&self) -> u32 {
        self.0.get() as u32
    }
    /// Takes over what the other says, whatever that is.
    #[inline(always)]
    pub(crate) fn put_from(&self, other: &Word<T>) {
        self.put_bits(other.bits());
    }
    /// For the few words that a rule of their own guards. The reason belongs next to the call.
    #[inline(always)]
    pub fn without_lock(&self) -> WithoutLock<'_, T> {
        WithoutLock(self)
    }
}
impl<T: Stored<Bits = i32>> Word<T> {
    /// The same word as a number.
    #[inline(always)]
    pub fn raw(&self) -> &Word<i32> {
        // SAFETY: both types are the same `UnsafeCell<i32>`, and each reads any bits.
        unsafe { &*core::ptr::from_ref(self).cast() }
    }
    /// An atomic load. It is before everything that comes after it here.
    #[inline(always)]
    pub fn load(&self) -> T::Read {
        T::read(self.atomic().load(SeqCst))
    }
    #[inline(always)]
    fn atomic(&self) -> &AtomicI32 {
        // SAFETY: the reference is aligned and lives as long as this one. Plain accesses of the same word are volatile.
        unsafe { AtomicI32::from_ptr(self.0.get()) }
    }
    #[inline(always)]
    pub(crate) fn store(&self, value: T::Written) {
        self.atomic().store(T::bits(value), SeqCst);
    }
    #[inline(always)]
    pub(crate) fn confirm(&self) {
        self.atomic().fetch_or(0, SeqCst);
    }
    /// Whether it was `from`, and is `to` now.
    #[inline(always)]
    pub(crate) fn exchange(&self, from: T::Written, to: T::Written) -> bool {
        self.atomic()
            .compare_exchange(T::bits(from), T::bits(to), SeqCst, SeqCst)
            .is_ok()
    }
}
impl Word<u64> {
    /// Publication counters can also be read outside the part's lock.
    #[inline(always)]
    pub fn load_long(&self) -> u64 {
        // SAFETY: the cell is an aligned i64 and lives for the borrow.
        unsafe { AtomicI64::from_ptr(self.0.get()) }.load(SeqCst) as u64
    }
}
impl WithoutLock<'_, u64> {
    #[inline(always)]
    pub fn store_long(self, value: u64) {
        // SAFETY: as in load_long. The cell permits shared mutation.
        unsafe { AtomicI64::from_ptr(self.0.0.get()) }.store(value as i64, SeqCst);
    }
}
impl Word<u32> {
    #[inline(always)]
    pub(crate) fn set_bits(&self, bits: u32) {
        self.atomic().fetch_or(bits as i32, SeqCst);
    }
    /// The same. Whether any of them was there before.
    #[inline(always)]
    pub(crate) fn has_set_bits(&self, bits: u32) -> bool {
        self.atomic().fetch_or(bits as i32, SeqCst) as u32 & bits != 0
    }
    /// All of them, which are gone then.
    #[inline(always)]
    pub(crate) fn take_bits(&self) -> u32 {
        self.atomic().swap(0, SeqCst) as u32
    }
    #[inline(always)]
    pub(crate) fn clear_bits(&self, bits: u32) {
        self.atomic().fetch_and(!bits as i32, SeqCst);
    }
}
impl Word<i32> {
    #[inline(always)]
    pub(crate) fn swap(&self, value: i32) -> i32 {
        self.atomic().swap(value, SeqCst)
    }
    /// Answers what it says then.
    #[inline(always)]
    pub(crate) fn add_one(&self) -> i32 {
        self.atomic().fetch_add(1, SeqCst).wrapping_add(1)
    }
    /// Wakes up to `count` of those who sleep on it.
    #[inline(always)]
    pub fn notify(&self, count: u32) {
        // SAFETY: the address is aligned and in the memory. It changes nothing there.
        unsafe { core::arch::wasm32::memory_atomic_notify(self.0.get(), count) };
    }
    /// Others may go on that wait for a change here.
    #[inline(always)]
    pub(crate) fn wake(&self) {
        self.wake_by(1);
    }
    /// The same where the lowest bits of the word say something else.
    #[inline(always)]
    pub(crate) fn wake_by(&self, more: i32) {
        self.atomic().fetch_add(more, SeqCst);
        self.notify(u32::MAX);
    }
}
/// A word that counts something.
pub trait Count: Stored<Bits = i32> {}
impl Count for i32 {}
impl Count for u32 {}

/// A word that may change without being written down first, because nobody relies on what it says: a [`Hint`], or a field of a row
/// that is free, see [`Fresh`](crate::free::Fresh). After an undo it says something else than before.
pub trait Unnoted: sealed::Sealed + Copy {
    type What: Stored;
    fn word(self) -> &'static Word<Self::What>;
}
pub(crate) mod sealed {
    pub trait Sealed {}
}
/// A word that is right whatever it says, such as the place where a search begins.
#[repr(transparent)]
pub struct Hint<T: Stored>(Word<T>);
impl<T: Stored> Hint<T> {
    #[inline(always)]
    pub fn get(&self) -> T::Read {
        self.0.get()
    }
    /// Anybody may change it at any time.
    #[inline(always)]
    pub fn put(&self, value: T::Written) {
        self.0.put(value);
    }
}
impl<T: Stored> sealed::Sealed for &'static Hint<T> {}
impl<T: Stored> Unnoted for &'static Hint<T> {
    type What = T;
    #[inline(always)]
    fn word(self) -> &'static Word<T> {
        &self.0
    }
}

/// A word that its caller changes without having the lock.
#[derive(Clone, Copy)]
pub struct WithoutLock<'word, T: Stored>(&'word Word<T>);
impl<T: Stored> WithoutLock<'_, T> {
    #[inline(always)]
    pub fn put(self, value: T::Written) {
        self.0.put(value);
    }
}
impl<T: Stored<Bits = i32>> WithoutLock<'_, T> {
    #[inline(always)]
    pub fn store(self, value: T::Written) {
        self.0.store(value);
    }
    /// Stores `to` if it is `from`, and says whether it was.
    #[inline(always)]
    pub fn replace(self, from: T::Written, to: T::Written) -> bool {
        self.0.exchange(from, to)
    }
}
impl WithoutLock<'_, Moment> {
    /// Makes it `moment`, unless it is later already. Answers what it says then. It writes nothing when it is later.
    #[inline(always)]
    pub fn raise(self, moment: Moment) -> Moment {
        // SAFETY: a `Word<Moment>` is a double, so it has the size and the alignment of this. Nobody reads or writes it in another way.
        let word = unsafe { AtomicU64::from_ptr(self.0.0.get().cast()) };
        let mut bits = word.load(SeqCst);
        loop {
            let latest = Moment(f64::from_bits(bits));
            if latest >= moment {
                return latest;
            }
            match word.compare_exchange(bits, moment.0.to_bits(), SeqCst, SeqCst) {
                Ok(_) => return moment,
                Err(other) => bits = other,
            }
        }
    }
}
impl WithoutLock<'_, u32> {
    /// Takes these bits away, and leaves those alone that others set at the same moment.
    #[inline(always)]
    pub fn clear(self, bits: u32) {
        self.0.clear_bits(bits);
    }
}
impl<T: Count> WithoutLock<'_, T> {
    /// Adds so many, and answers what it says then.
    #[inline(always)]
    pub fn count(self, more: i32) -> i32 {
        let before = self.0.raw().atomic().fetch_add(more, SeqCst);
        before.wrapping_add(more)
    }
}
impl WithoutLock<'_, i32> {
    /// Answers what it says then.
    #[inline(always)]
    pub fn add_one(self) -> i32 {
        self.0.add_one()
    }
    #[inline(always)]
    pub fn wake(self) {
        self.0.wake();
    }
}

/// A word that only this Worker reads and writes, in its [`Area`](crate::tables::area::Area).
#[repr(transparent)]
pub struct Own<T: Stored>(Word<T>);
impl<T: Stored> Own<T> {
    #[inline(always)]
    pub fn get(&self) -> T::Read {
        self.0.get()
    }
    #[inline(always)]
    pub fn is(&self, value: T::Written) -> bool {
        self.0.is(value)
    }
    #[inline(always)]
    pub fn put(&self, value: T::Written) {
        self.0.put(value);
    }
}
impl Own<i32> {
    /// Plain loads before this are done before the atomic loads after it, also on ARM. A store to a word that only this Worker
    /// writes does that, and costs less than a fence on x86.
    #[inline(always)]
    pub fn settle_loads(&self) {
        self.0.store(0);
    }
}

/// Something that a word names with a number above 0.
pub trait Named: Copy + 'static {
    fn from_word(word: i32) -> Option<Self>;
    fn word(self) -> i32;
}
/// A word that is 0 when it names nothing.
pub struct OrZero<T>(T);
impl<T: Named> Stored for OrZero<T> {
    type Bits = i32;
    type Read = Option<T>;
    type Written = Option<T>;
    #[inline(always)]
    fn read(bits: i32) -> Option<T> {
        T::from_word(bits)
    }
    #[inline(always)]
    fn bits(value: Option<T>) -> i32 {
        value.map_or(0, T::word)
    }
}
/// A word that is -1 when it names nothing. Everything else is one less than what `Named` says.
pub struct OrMinusOne<T>(T);
impl<T: Named> Stored for OrMinusOne<T> {
    type Bits = i32;
    type Read = Option<T>;
    type Written = Option<T>;
    #[inline(always)]
    fn read(bits: i32) -> Option<T> {
        T::from_word(bits.wrapping_add(1))
    }
    #[inline(always)]
    fn bits(value: Option<T>) -> i32 {
        value.map_or(0, T::word).wrapping_sub(1)
    }
}
/// A word that is one more than what it says, and 0 for nothing.
pub struct OneMore<T>(T);
impl<T: Stored<Bits = i32, Read = T, Written = T>> Stored for OneMore<T> {
    type Bits = i32;
    type Read = Option<T>;
    type Written = Option<T>;
    #[inline(always)]
    fn read(bits: i32) -> Option<T> {
        if bits == 0 {
            None
        } else {
            Some(T::read(bits.wrapping_sub(1)))
        }
    }
    #[inline(always)]
    fn bits(value: Option<T>) -> i32 {
        value.map_or(0, |value| T::bits(value).wrapping_add(1))
    }
}
/// A moment that is 0 when there is none.
pub struct OrNever;
impl Stored for OrNever {
    type Bits = f64;
    type Read = Option<Moment>;
    type Written = Option<Moment>;
    #[inline(always)]
    fn read(bits: f64) -> Option<Moment> {
        if bits == 0.0 {
            None
        } else {
            Some(Moment(bits))
        }
    }
    #[inline(always)]
    fn bits(moment: Option<Moment>) -> f64 {
        moment.map_or(0.0, |Moment(moment)| moment)
    }
}
