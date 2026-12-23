//! Text on its way out, such as a file of `/proc`. It is written onto the Worker's stage while the lock is taken, so all of it
//! says one moment, and it leaves the stage as the bytes of any other `read` do.
//!
//! How far it goes is in the Worker's area. So a writer is one register, and every function may take it.
//!
//! A literal in Rust is data of the module, and there must be none. [`say!`] turns one into numbers in the code.
use crate::area::{Area, STAGE_BYTES};
use crate::table::*;

const WORD: u32 = 8;
/// The longest that one `say!` takes.
pub const LONGEST: usize = 64;

#[derive(Clone, Copy)]
pub struct Text(Area);
impl Text {
    #[inline(always)]
    pub fn begin(worker: u32) -> Text {
        let text = Text(Area::of(worker));
        put(text.0.text_end(), 0);
        text
    }
    /// More than `STAGE_BYTES` when it did not fit. What was too much is not there then.
    #[inline(always)]
    pub fn bytes(self) -> u32 {
        get(self.0.text_end()) as u32
    }
    /// Moves the end, and answers where there is room for so many bytes. At the end of the stage that is where all goes that
    /// nobody will read.
    #[inline(always)]
    fn room(self, bytes: u32) -> At {
        let end = self.bytes();
        put(self.0.text_end(), (end + bytes) as i32);
        self.0.stage()
            + if end + bytes <= STAGE_BYTES {
                end
            } else {
                STAGE_BYTES
            }
    }
    /// The first bytes of a number.
    #[inline(never)]
    pub fn part(self, packed: u64, bytes: u32) {
        // Eight are written always. The next ones go over those that were too many.
        put_long(self.room(bytes), packed);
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
        let to = self.room(digits);
        let mut left = value;
        // From the last digit to the first. Twenty at most, and behind the stage there is room for them.
        for place in (0..digits).rev() {
            put_byte(to + place, b'0' + (left % TEN) as u8);
            left /= TEN;
        }
    }
    /// Bytes that are in the tables, such as a name.
    #[inline(never)]
    pub fn copy(self, from: At, bytes: u32) {
        let fits = self.bytes() + bytes <= STAGE_BYTES;
        let to = self.room(bytes);
        if fits {
            carry(from, to, bytes);
        }
    }
}
/// Eight bytes of a text from `index` on, with zeros after its end.
pub const fn pack(text: &[u8], index: usize) -> u64 {
    let mut packed = 0;
    let mut at = 0;
    while at < WORD as usize && index + at < text.len() {
        packed |= (text[index + at] as u64) << (at * 8);
        at += 1;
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
