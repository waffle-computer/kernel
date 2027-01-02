//! The memory of the program. Every look into it is in this file or in `registers`: other threads may write it at any moment, so
//! what is read once is used once, and only a [`Span`] leads there.
use crate::registers::{put_whole, take_into};
use crate::turns::caller;
use abi::layout::{Errno, area, shown, wire};
use abi::{Failure, LED, ON_STAGE, REGISTERS};
use core::arch::asm;
use memory::{holds, is_ahead, start};

/// All of the memory that this module sees is the program's, as far as the program counts it.
#[cfg(not(feature = "lane"))]
mod memory {
    use core::arch::{asm, global_asm};

    // How large the program was when that last mattered, in bytes. It only ever grows, until the host lets another process or
    // program into the memory and makes this 0.
    global_asm!(".globaltype known, i64", ".globl known", "known:");
    // SAFETY: JavaScript offers this function with this type.
    #[link(wasm_import_module = "program")]
    unsafe extern "C" {
        /// How many pages the program counts as its memory, which has at least as many. It can have more, because it was made
        /// larger ahead or was that of a larger program before. An address there is as wrong as one outside.
        safe fn pages() -> u32;
    }

    /// Where the program's address 0 is.
    #[inline(always)]
    pub fn start() -> u32 {
        0
    }
    /// Whether so many bytes from `at` on are in the memory of the program. It never says yes for bytes that go around its end.
    #[inline(always)]
    pub fn holds(at: u32, bytes: u32) -> bool {
        let end = at as u64 + bytes as u64;
        let known: u64;
        // SAFETY: the global is made above with this type. This leaves the operand stack as it was.
        unsafe {
            asm!("global.get known", "local.set {}", out(local) known, options(pure, readonly, nostack))
        };
        end <= known || has_grown(end)
    }
    /// Asking for the size leaves Wasm, so it is not done for every call.
    #[inline(never)]
    fn has_grown(end: u64) -> bool {
        const PAGE_BITS: u32 = 16;
        let size = (pages() as u64) << PAGE_BITS;
        // SAFETY: as in `holds`, and it can be changed.
        unsafe { asm!("local.get {}", "global.set known", in(local) size, options(nostack)) };
        end <= size
    }
    /// All of its memory is here, so nothing of it is anywhere else.
    #[inline(always)]
    pub fn is_ahead(_at: u32, _bytes: u32) -> bool {
        false
    }
}
/// The memory has the tables of the kernel, and the program's is only the room behind them. JavaScript copies there what a call
/// names, to the place that this has in the window of the program's lane. So an address of the program is one in the window.
///
/// The program writes the window at any time. Whatever it says, this is the only limit between it and the tables.
#[cfg(feature = "lane")]
mod memory {
    use abi::layout::lane::{AHEAD_BYTES, WINDOW_BYTES};
    use core::arch::{asm, global_asm};

    // It can't change, and the sizes of the tables decide it. JavaScript gives no other number than where the room begins, and has
    // looked that all of the room is in the memory.
    global_asm!(
        ".globaltype room, i32, immutable",
        ".import_module room, room",
        ".import_name room, start",
    );
    /// Where the program's address 0 is.
    #[inline(always)]
    pub fn start() -> u32 {
        let start: u32;
        // SAFETY: the global is imported above with this type. This leaves the operand stack as it was.
        unsafe {
            asm!("global.get room", "local.set {}", out(local) start, options(pure, nomem, nostack))
        };
        start
    }
    /// Whether so many bytes from `at` on are in the room. It never says yes for bytes that go around its end: the sum of two such
    /// numbers fits into 64 bits.
    #[inline(always)]
    pub fn holds(at: u32, bytes: u32) -> bool {
        at as u64 + bytes as u64 <= WINDOW_BYTES as u64
    }
    /// Whether so many bytes from `at` on are among those that a program can send ahead of a call, because they don't fit into the
    /// window. They have the addresses behind it. JavaScript has them, and looks whether the program has sent so many.
    #[inline(always)]
    pub fn is_ahead(at: u32, bytes: u32) -> bool {
        bytes > 0
            && at >= WINDOW_BYTES
            && at as u64 + bytes as u64 <= (WINDOW_BYTES + AHEAD_BYTES) as u64
    }
}

/// Some bytes that the program has named. They are in its memory, which never shrinks, so this holds for good. A place in it is a
/// distance from its start, and one outside is a mistake of this module, which ends the program as a trap does.
#[derive(Clone, Copy)]
// Safety invariant: `bytes` bytes from `at` on are in the memory of the program, where `at` is an address as the program has it. Or
// they were sent ahead, and then only JavaScript gets them: `place` ends the program.
pub struct Span {
    at: u32,
    bytes: u32,
}
/// What a call answers that names bytes outside the memory.
#[inline(always)]
pub fn bad_address<T>() -> Result<T, Failure> {
    Err(Errno::EFAULT.into())
}
impl Span {
    pub const NONE: Span = Span { at: 0, bytes: 0 };
    /// Nothing when they are not all in the memory.
    #[inline(always)]
    pub fn of(at: u32, bytes: u32) -> Option<Span> {
        if holds(at, bytes) {
            Some(Span { at, bytes })
        } else {
            None
        }
    }
    /// The same for bytes that only move, which the program can have sent ahead.
    #[inline(always)]
    pub(crate) fn of_moved(at: u32, bytes: u32) -> Option<Span> {
        if is_ahead(at, bytes) {
            return Some(Span { at, bytes });
        }
        Span::of(at, bytes)
    }
    /// Nothing for a pointer that is 0, with which a program says that it wants no answer there.
    #[inline(always)]
    pub fn unless_at_zero(self) -> Option<Span> {
        if self.at == 0 { None } else { Some(self) }
    }
    /// The first `bytes` of the stage go to its start. It goes on behind them.
    #[inline(always)]
    pub fn fill_next(&mut self, bytes: u32) {
        if bytes > 0 {
            take(0, self.split_off(bytes));
        }
    }
    #[inline(always)]
    fn is_empty(self) -> bool {
        self.bytes == 0
    }
    /// The address of the first one, as the program has it.
    #[inline(always)]
    pub fn at(self) -> u32 {
        self.at
    }
    /// How many they are.
    #[inline(always)]
    pub fn bytes(self) -> u32 {
        self.bytes
    }
    /// Whether both have a byte in common.
    #[inline(always)]
    fn touches(self, other: Span) -> bool {
        // Neither goes around the end of the memory, so one of them begins in the other one.
        let is_in = |at: u32, span: Span| at.wrapping_sub(span.at) < span.bytes;
        !self.is_empty() && !other.is_empty() && (is_in(self.at, other) || is_in(other.at, self))
    }
    /// From the first byte of both to the last one, with all that is between them. An empty one adds nothing.
    #[inline(always)]
    fn up_to(self, other: Span) -> Span {
        if self.is_empty() {
            return other;
        }
        if other.is_empty() {
            return self;
        }
        let at = self.at.min(other.at);
        let last = (self.at + (self.bytes - 1)).max(other.at + (other.bytes - 1));
        // All 4 GiB would be one more than fits.
        let bytes = (last - at).saturating_add(1);
        Span { at, bytes }
    }
    /// The first `bytes` of them, or all if there are fewer.
    #[inline(always)]
    pub fn first(mut self, bytes: u32) -> Span {
        self.split_off(self.bytes.min(bytes))
    }
    /// Puts them onto the stage, at its start. There may not be more than it holds.
    #[inline(always)]
    pub fn to_stage(self) {
        put(0, self);
    }
    /// Fills them from the start of the stage.
    #[inline(always)]
    pub fn fill_from_stage(self) {
        take(0, self);
    }
    /// Where this is for the module, for something that takes `bytes` bytes from there. Nothing else makes such an address.
    ///
    /// # Safety-usable invariant
    ///
    /// So many bytes from the address on are in the memory of the program.
    #[inline(always)]
    pub fn place(self, bytes: u32) -> u32 {
        self.need(bytes);
        if is_ahead(self.at, bytes) {
            core::arch::wasm32::unreachable();
        }
        start() + self.at
    }
    #[inline(always)]
    fn need(self, bytes: u32) {
        if bytes > self.bytes {
            core::arch::wasm32::unreachable();
        }
    }
    /// The first `bytes` of them. This one goes on behind those.
    #[inline(always)]
    pub fn split_off(&mut self, bytes: u32) -> Span {
        self.need(bytes);
        let first = Span { at: self.at, bytes };
        *self = Span {
            at: self.at.wrapping_add(bytes),
            bytes: self.bytes - bytes,
        };
        first
    }
}
// Loads and stores at a fixed distance from the start. Each load is made once, whatever becomes of its value: the compiler could
// read plain memory twice, and find something else there. None needs an alignment.
macro_rules! loads {
    ($($name:ident: $Type:ty, $Loaded:ty = $code:literal;)+) => {
        impl Span {$(
            #[inline(always)]
            pub fn $name<const FROM: u32>(self) -> $Loaded {
                let at = self.place(FROM + size_of::<$Type>() as u32);
                let value: $Loaded;
                // SAFETY: `place` says that these bytes are in the memory. This leaves the operand stack as it was.
                unsafe {
                    asm!(
                        "local.get {at}", concat!($code, " {from}:p2align=0"), "local.set {value}",
                        at = in(local) at, from = const FROM, value = out(local) value, options(readonly, nostack),
                    )
                };
                value
            }
        )+}
    };
}
loads! {
    byte: u8, u32 = "i32.load8_u";
    half: u16, u32 = "i32.load16_u";
    word: u32, u32 = "i32.load";
    long: u64, u64 = "i64.load";
}
// The word at the start, as all threads of the program agree on it by now. It has to be aligned, or the program ends.
#[cfg(not(feature = "lane"))]
macro_rules! shared_loads {
    ($($name:ident: $Type:ty = $code:literal;)+) => {
        impl Span {$(
            #[inline(always)]
            pub fn $name(self) -> $Type {
                let at = self.place(size_of::<$Type>() as u32);
                let value: $Type;
                // SAFETY: as for the other loads.
                unsafe {
                    asm!(
                        "local.get {at}", concat!($code, " 0"), "local.set {value}",
                        at = in(local) at, value = out(local) value, options(nostack),
                    )
                };
                value
            }
        )+}
    };
}
#[cfg(not(feature = "lane"))]
shared_loads! {
    shared_word: u32 = "i32.atomic.load";
    shared_long: u64 = "i64.atomic.load";
}
macro_rules! stores {
    ($($name:ident: $Type:ty, $Stored:ty = $code:literal;)+) => {
        impl Span {$(
            #[inline(always)]
            pub fn $name<const TO: u32>(self, value: $Stored) {
                let at = self.place(TO + size_of::<$Type>() as u32);
                // SAFETY: as for a load. The program has named these bytes to have something written there.
                unsafe {
                    asm!(
                        "local.get {at}", "local.get {value}", concat!($code, " {to}:p2align=0"),
                        at = in(local) at, value = in(local) value, to = const TO, options(nostack),
                    )
                };
            }
        )+}
    };
}
stores! {
    put_byte: u8, u32 = "i32.store8";
    put_half: u16, u32 = "i32.store16";
    put_word: u32, u32 = "i32.store";
    put_long: u64, u64 = "i64.store";
}

// Between the program and the stage

/// JavaScript copies many bytes at once faster than registers do. It does so while nobody has the lock. The addresses are as the
/// program has them.
mod stage {
    // SAFETY: JavaScript offers functions with these types. The callers have looked that the addresses are in the memory.
    #[link(wasm_import_module = "stage")]
    unsafe extern "C" {
        pub safe fn fill(from: u32, offset: u32, bytes: u32);
        pub safe fn empty(offset: u32, to: u32, bytes: u32);
        pub safe fn pour(from: u32, bytes: u32);
        /// From a place in the memory of the kernel, which a step has shown.
        pub safe fn lift(from: u32, to: u32, bytes: u32);
        /// To a place in the memory of the kernel, which a step has lent to this Worker.
        pub safe fn lower(from: u32, to: u32, bytes: u32);
        pub safe fn clear(to: u32, bytes: u32);
    }
}
mod kernel {
    // SAFETY: the kernel's module offers functions with these types. They take numbers, and cut an offset to the stage.
    #[link(wasm_import_module = "kernel")]
    unsafe extern "C" {
        pub safe fn put_long(caller: u32, offset: u32, value: u64);
        pub safe fn take_long(caller: u32, offset: u32) -> u64;
    }
}

const LONG: u32 = size_of::<u64>() as u32;
/// Whether JavaScript copies so many bytes, because it is faster with many than registers are. Those of a program behind a lane it
/// always does: it takes them from the window and puts them there, so they never are in the room.
#[inline(always)]
fn is_for_javascript(bytes: u32) -> bool {
    const FROM: u32 = 2048;
    cfg!(feature = "lane") || bytes >= FROM
}

impl Span {
    /// Fills it with what is on the stage from `offset` on.
    #[inline(always)]
    pub fn take_from_stage(self, offset: u32) {
        take(offset, self);
    }
}
/// A number that a call has left on the stage for this module.
#[inline(always)]
pub fn take_long(offset: u32) -> u64 {
    kernel::take_long(caller(), offset)
}
/// Puts it back there.
#[inline(always)]
pub fn put_long(offset: u32, value: u64) {
    kernel::put_long(caller(), offset, value);
}
/// Where the bytes of a long read are in the memory of the kernel, as `pipes::show` has left it on the stage.
#[derive(Clone, Copy)]
pub struct Shown {
    /// The place of the first one in its stream.
    pub tail: u32,
    first: u32,
    first_bytes: u32,
    /// What goes around the end of the ring.
    rest: u32,
}
impl Shown {
    /// What the last step has shown.
    #[inline(always)]
    pub fn last() -> Shown {
        const { assert!(shown::FIRST == shown::TAIL + 4 && shown::REST == shown::FIRST_BYTES + 4) };
        let start = take_long(shown::TAIL);
        let sizes = take_long(shown::FIRST_BYTES);
        Shown {
            tail: start as u32,
            first: (start >> u32::BITS) as u32,
            first_bytes: sizes as u32,
            rest: (sizes >> u32::BITS) as u32,
        }
    }
}
/// A block that a step has lent to this Worker, to be filled by JavaScript: its number, and where it is in the memory of the kernel.
#[derive(Clone, Copy)]
pub struct Lent {
    pub block: u32,
    place: u32,
}
impl Lent {
    /// The one of the last step.
    #[inline(always)]
    pub fn last() -> Lent {
        const { assert!(shown::FIRST == shown::TAIL + 4) };
        let said = take_long(shown::TAIL);
        Lent {
            block: said as u32,
            place: (said >> u32::BITS) as u32,
        }
    }
}
/// Bytes of the program onto the stage.
#[inline(never)]
pub fn put(mut offset: u32, mut from: Span) {
    if is_for_javascript(from.bytes) {
        return stage::fill(from.at, offset, from.bytes);
    }
    while from.bytes >= REGISTERS {
        put_whole(offset, from.split_off(REGISTERS));
        offset += REGISTERS;
    }
    while from.bytes >= LONG {
        kernel::put_long(caller(), offset, from.split_off(LONG).long::<0>());
        offset += LONG;
    }
    if from.is_empty() {
        return;
    }
    let mut rest = 0;
    for index in 0..from.bytes {
        rest |= (from.split_off(1).byte::<0>() as u64) << (index * u8::BITS);
    }
    kernel::put_long(caller(), offset, rest);
}
/// Bytes from the stage into the program.
#[inline(never)]
pub fn take(mut offset: u32, mut to: Span) {
    if is_for_javascript(to.bytes) {
        return stage::empty(offset, to.at, to.bytes);
    }
    while to.bytes >= REGISTERS {
        take_into(offset, to.split_off(REGISTERS));
        offset += REGISTERS;
    }
    while to.bytes >= LONG {
        to.split_off(LONG)
            .put_long::<0>(kernel::take_long(caller(), offset));
        offset += LONG;
    }
    if to.is_empty() {
        return;
    }
    // Not one more: what follows is the program's.
    let mut rest = kernel::take_long(caller(), offset);
    while !to.is_empty() {
        to.split_off(1).put_byte::<0>(rest as u32);
        rest >>= u8::BITS;
    }
}

// Paths

/// A path of the program that can go to the kernel: in registers when it has up to 64 bytes, and over the stage before that when it is
/// longer. Each byte is read once, or its start could be another one than what the kernel walks along. The bytes behind it may be
/// anything, but they are in the memory. Where the memory ends too soon for that, all of the path goes over the stage.
#[derive(Clone, Copy)]
pub struct Path {
    /// The 64 bytes that go into registers.
    registers: Span,
    /// What goes over the stage, when that is needed.
    text: Span,
    /// As the kernel gets it.
    bytes: u32,
}
impl Path {
    /// Nothing for one that is not in the memory.
    #[inline(always)]
    pub fn of(at: u32, bytes: u32) -> Option<Path> {
        let short = Span::of(at, REGISTERS).filter(|_| bytes <= REGISTERS);
        match short {
            Some(registers) => Some(Path {
                registers,
                text: registers,
                bytes,
            }),
            None => Path::on_stage(at, bytes),
        }
    }
    /// A longer one, or one so close to the end of the memory that a whole piece cannot be read, or one that is too long. The kernel
    /// refuses that by its length, between its other checks, so nobody reads its text.
    #[inline(always)]
    fn on_stage(at: u32, bytes: u32) -> Option<Path> {
        let exact = Span::of(at, bytes)?;
        let (text, bytes) = match bytes {
            0 => (Span::NONE, 0),
            1..=area::LONGEST_PATH => {
                let whole = Span::of(at, bytes.next_multiple_of(REGISTERS));
                (whole.unwrap_or(exact), bytes | ON_STAGE)
            }
            _ => (Span::NONE, area::LONGEST_PATH + 1),
        };
        Some(Path {
            // The call loads them all the same, and the kernel doesn't look at them.
            registers: Span::of(0, REGISTERS)?,
            text,
            bytes,
        })
    }
    /// The same path when it goes on where it has left a folder of the computer. What is left of it is with the kernel.
    #[inline(always)]
    pub fn led(self) -> Path {
        Path {
            bytes: LED,
            text: Span::NONE,
            ..self
        }
    }
    /// How many, and whether they all are on the stage.
    #[inline(always)]
    pub fn bytes(self) -> u32 {
        self.bytes
    }
    /// Where its first bytes are for the module, unless they are on the stage.
    ///
    /// # Safety-usable invariant
    ///
    /// 64 bytes from there on are in the memory of the program.
    #[inline(always)]
    pub fn start(self) -> u32 {
        self.registers.place(REGISTERS)
    }
    /// Puts a long one onto the stage. A walk under the lock writes over it there, so it goes before each call of the kernel.
    #[inline(always)]
    pub fn send(self) {
        self.send_to(0);
    }
    /// The same for the second one of a call, which goes behind the room for the first.
    #[inline(always)]
    pub fn send_second(self) {
        self.send_to(area::PATH_BYTES);
    }
    #[inline(always)]
    fn send_to(self, offset: u32) {
        if self.bytes > REGISTERS {
            send_whole(self.text, offset);
        }
    }
}
#[inline(never)]
fn send_whole(mut path: Span, mut offset: u32) {
    while path.bytes >= REGISTERS {
        put_whole(offset, path.split_off(REGISTERS));
        offset += REGISTERS;
    }
    // At the end of the memory, and nowhere else.
    if !path.is_empty() {
        put(offset, path);
    }
}

// Lists of pieces, as `readv` and `writev` have them

/// An address and a length.
const PIECE_BYTES: u32 = 8;
/// One call moves no more, as on Linux: the largest count that ends with a page.
pub const LONGEST_CALL: u32 = 0x7fff_f000;

/// The list of a call, and how far the call has come in it. It reads each piece once, when it gets there, and keeps it.
#[derive(Clone, Copy)]
pub struct Pieces {
    list: Span,
    current: Span,
}
impl Pieces {
    /// The list, and how many bytes all pieces have together, cut to what one call moves. As on Linux, nothing is moved when any
    /// piece is outside the memory, also when those before it are right, and a list of no pieces may have any address.
    #[inline(always)]
    pub fn of(at: u32, count: u32) -> Result<(Pieces, u32), Errno> {
        if count > wire::MOST_PIECES as u32 {
            return Err(Errno::EINVAL);
        }
        let list = match count {
            0 => Span::NONE,
            _ => Span::of(at, count * PIECE_BYTES).ok_or(Errno::EFAULT)?,
        };
        let mut left = list;
        let mut total = 0;
        while !left.is_empty() {
            let bytes = piece(left.split_off(PIECE_BYTES))
                .ok_or(Errno::EFAULT)?
                .bytes;
            // Neither is over 4 GiB, so the sum of two is right in 64 bits.
            total = (total as u64 + bytes as u64).min(LONGEST_CALL as u64) as u32;
        }
        Ok((
            Pieces {
                list,
                current: Span::NONE,
            },
            total,
        ))
    }
    /// All bytes of a call that has no list.
    #[inline(always)]
    pub fn one(bytes: Span) -> Pieces {
        Pieces {
            list: Span::NONE,
            current: bytes,
        }
    }
    /// All that this knows, for a function that has no stack: the list, and what is left of the piece where it is.
    #[inline(always)]
    pub fn spans(self) -> (Span, Span) {
        (self.list, self.current)
    }
    #[inline(always)]
    pub fn at(list: Span, current: Span) -> Pieces {
        Pieces { list, current }
    }
    /// The checked suffix of this piece. A wake must not read the list again to find it.
    #[cfg(not(feature = "lane"))]
    #[inline(always)]
    pub fn remaining(&self, left: u32) -> Span {
        self.current.first(left)
    }
    /// The next bytes that are together, `most` of them or fewer, and none at the end. A piece that another thread has put outside
    /// the memory since `of` looked ends the list.
    #[inline(always)]
    fn next(&mut self, most: u32) -> Span {
        while self.current.is_empty() {
            if self.list.is_empty() {
                return Span::NONE;
            }
            let Some(next) = piece(self.list.split_off(PIECE_BYTES)) else {
                self.list = Span::NONE;
                return Span::NONE;
            };
            self.current = next;
        }
        self.current.split_off(self.current.bytes.min(most))
    }
    /// Goes on by `most` bytes and does something with each part. Answers how many bytes there were.
    #[inline(always)]
    fn walk(&mut self, most: u32, mut each: impl FnMut(u32, Span)) -> u32 {
        let mut done = 0;
        while done < most {
            let part = self.next(most - done);
            if part.is_empty() {
                break;
            }
            each(done, part);
            done += part.bytes;
        }
        done
    }
    /// Puts the next `most` bytes onto the stage. Answers how many there were.
    #[inline(always)]
    pub fn gather(&mut self, most: u32) -> u32 {
        self.walk(most, put)
    }
    /// The same, and how many of them are in the first piece.
    #[inline(always)]
    pub fn gather_from_first(&mut self, most: u32) -> (u32, u32) {
        let mut first = 0;
        let staged = self.walk(most, |at, part| {
            if at == 0 {
                first = part.bytes;
            }
            put(at, part);
        });
        (staged, first)
    }
    /// Puts the next `most` bytes into the pages that the kernel has taken for this Worker, behind those that are there already.
    /// Answers how many there were.
    #[inline(always)]
    pub fn pour(&mut self, most: u32) -> u32 {
        self.walk(most, |_, part| stage::pour(part.at, part.bytes))
    }
    /// Puts the first `most` bytes of the stage where the list says. Answers how many had a place.
    #[inline(always)]
    pub fn scatter(&mut self, most: u32) -> u32 {
        self.walk(most, take)
    }
    /// The same, and `brought` reaches over them too.
    #[inline(always)]
    pub fn scatter_beside(&mut self, brought: &mut Span, most: u32) -> u32 {
        self.walk(most, |at, part| {
            take(at, part);
            *brought = brought.up_to(part);
        })
    }
    /// Whether they are so long, one with another, that JavaScript copies each of them faster than registers do. All of them have
    /// `total` bytes.
    #[inline(always)]
    pub fn are_long(&self, total: u32) -> bool {
        let count = (self.list.bytes / PIECE_BYTES).max(1);
        is_for_javascript(total / count)
    }
    /// Whether the next `most` bytes go over the list that says where, which says something else afterwards, or over `brought`. That
    /// reaches from the first to the last byte, so this also says yes for a piece that lies between two others.
    #[inline(always)]
    pub fn are_over_what_counts(mut self, brought: Span, most: u32) -> bool {
        let list = self.list;
        let mut is_over = false;
        self.walk(most, |_, part| {
            is_over |= part.touches(list) || part.touches(brought)
        });
        is_over
    }
    /// Puts the first `most` bytes that a step has shown where the list says. Answers how many had a place.
    #[inline(always)]
    pub fn lift(&mut self, shown: Shown, most: u32) -> u32 {
        self.walk(most, |done, mut part| {
            let before_end = shown.first_bytes.saturating_sub(done).min(part.bytes);
            if before_end > 0 {
                stage::lift(shown.first + done, part.at, before_end);
                part.split_off(before_end);
            }
            if !part.is_empty() {
                let from = done + before_end - shown.first_bytes;
                stage::lift(shown.rest + from, part.at, part.bytes);
            }
        })
    }
    /// Puts the first `most` bytes into a block that a step has lent, and answers how many the list had.
    #[inline(always)]
    pub fn lower(&mut self, block: Lent, most: u32) -> u32 {
        self.walk(most, |done, part| {
            stage::lower(part.at, block.place + done, part.bytes);
        })
    }
    /// The next `most` bytes are 0.
    #[inline(always)]
    pub fn clear(mut self, most: u32) {
        self.walk(most, |_, part| stage::clear(part.at, part.bytes));
    }
    /// Goes on by so many bytes and moves none.
    #[inline(always)]
    pub fn skip(&mut self, most: u32) {
        self.walk(most, |_, _| {});
    }
}
/// An empty one may have any address, as on Linux.
#[inline(always)]
fn piece(entry: Span) -> Option<Span> {
    let bytes = entry.word::<4>();
    if bytes == 0 {
        return Some(Span::NONE);
    }
    Span::of_moved(entry.word::<0>(), bytes)
}
