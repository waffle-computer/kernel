//! Text on its way out, such as a file of `/proc`. It is written onto the Worker's stage while the lock is taken, so all of it
//! says one moment, and it leaves the stage as the bytes of any other `read` do.
//!
//! How far it goes is in the Worker's area. So a writer is one register, and every function may take it.
//!
//! A literal in Rust is data of the module, and there must be none. [`say!`] turns one into numbers in the code.
use crate::bytes::Bytes;
use crate::ids::WorkerId;
use crate::tables::area::{Area, STAGE_BYTES};

const WORD: u32 = 8;
/// The longest that one `say!` takes.
pub const LONGEST: usize = 64;

#[derive(Clone, Copy)]
pub struct Text(&'static Area);
impl Text {
    #[inline(always)]
    pub fn begin(worker: WorkerId) -> Text {
        let text = Text(worker.area());
        text.0.text_end().put(0);
        text
    }
    /// The one that this Worker has begun.
    #[inline(always)]
    pub fn of(worker: WorkerId) -> Text {
        Text(worker.area())
    }
    /// More than `STAGE_BYTES` when it did not fit. What was too much is not there then.
    #[inline(always)]
    pub fn bytes(self) -> u32 {
        self.0.text_end().get()
    }
    /// Moves the end, and answers where there is room for so many bytes. At the end of the stage that is where all goes that
    /// nobody will read. The end never goes around, so it doesn't come back to the stage from there.
    #[inline(always)]
    fn room(self, bytes: u32) -> &'static Bytes {
        let end = self.bytes();
        let after = end.saturating_add(bytes);
        self.0.text_end().put(after);
        self.0.behind_stage(if after <= STAGE_BYTES {
            end
        } else {
            STAGE_BYTES
        })
    }
    /// The first bytes of a number.
    #[inline(never)]
    pub fn part(self, packed: u64, bytes: u32) {
        // Eight are written always. The next ones go over those that were too many.
        self.room(bytes).put_long(0, packed);
    }
    #[inline(always)]
    pub fn byte(self, byte: u8) {
        self.part(byte as u64, 1);
    }
    /// A number in decimal digits.
    #[inline(never)]
    pub fn number(self, value: u64) {
        const TEN: u64 = 10;
        let mut digits = 1;
        let mut rest = value / TEN;
        while rest != 0 {
            digits += 1;
            rest /= TEN;
        }
        let room = self.room(digits);
        let mut left = value;
        // From the last digit to the first. Twenty at most, and behind the stage there is room for them.
        for place in (0..digits).rev() {
            room.put_byte(place, b'0' + (left % TEN) as u8);
            left /= TEN;
        }
    }
    /// The same with a sign when it is below 0.
    #[inline(never)]
    pub fn signed(self, value: i32) {
        if value < 0 {
            self.byte(b'-');
        }
        self.number(value.unsigned_abs() as u64);
    }
    /// A number that ends in a certain column.
    #[inline(never)]
    pub fn number_in(self, columns: u32, value: u64) {
        const TEN: u64 = 10;
        let mut left = value / TEN;
        for _ in 1..columns {
            if left == 0 {
                self.byte(b' ');
            }
            left /= TEN;
        }
        self.number(value);
    }
    /// Goes back to where the text had `bytes` bytes, to write what follows once more.
    #[inline(always)]
    pub fn back_to(self, bytes: u32) {
        self.0.text_end().put(bytes);
    }
    /// The area of the Worker that writes it.
    #[inline(always)]
    pub fn area(self) -> &'static Area {
        self.0
    }
    /// Bytes that are in the tables, such as a name.
    #[inline(never)]
    pub fn copy(self, from: &Bytes) {
        let fits = self.bytes().saturating_add(from.len()) <= STAGE_BYTES;
        let room = self.room(from.len());
        if fits {
            room.take(from);
        }
    }
}
/// Eight bytes of a text from `index` on, with zeros after its end.
pub const fn pack(text: &[u8], index: usize) -> u64 {
    let Some((_, mut rest)) = text.split_at_checked(index) else {
        return 0;
    };
    let mut packed = 0;
    let mut shift = 0;
    while let [byte, after @ ..] = rest {
        if shift == u64::BITS {
            break;
        }
        packed |= (*byte as u64) << shift;
        shift += u8::BITS;
        rest = after;
    }
    packed
}
/// How many bytes `pack` finds there.
pub const fn count(text: &[u8], index: usize) -> u32 {
    let left = text.len().saturating_sub(index);
    if left < WORD as usize {
        left as u32
    } else {
        WORD
    }
}
/// Writes a literal of up to 64 bytes.
#[macro_export]
macro_rules! say {
    ($text:expr, $words:literal) => {{
        const WORDS: &[u8] = $words.as_bytes();
        const { assert!(WORDS.len() <= $crate::text::LONGEST) };
        $crate::say!(@ $text, WORDS, 0 8 16 24 32 40 48 56);
    }};
    (@ $text:expr, $words:ident, $($at:literal)+) => {$(
        if const { $crate::text::count($words, $at) != 0 } {
            $text.part(const { $crate::text::pack($words, $at) }, const { $crate::text::count($words, $at) });
        }
    )+};
}
