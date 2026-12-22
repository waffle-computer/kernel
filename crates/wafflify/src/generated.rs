//! Generated modules for the unit tests.

use alloc::vec;
use alloc::vec::Vec;
use arbitrary::Unstructured;

const SEED: u64 = 0x51_7e_c0_de;
const ENTROPY_BYTES: usize = 4096;

/// A fixed stream of pseudorandom numbers.
pub struct Random(u64);

impl Random {
    pub fn next(&mut self) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 as usize
    }
}

/// Up to `count` valid modules, half with only the proposals Wafflify admits and half with
/// others too, and the random numbers after them.
pub fn modules(count: usize) -> (Vec<Vec<u8>>, Random) {
    let mut random = Random(SEED);
    let mut modules = Vec::new();
    for case in 0..count {
        let mut entropy = vec![0u8; ENTROPY_BYTES];
        for byte in &mut entropy {
            *byte = random.next() as u8;
        }
        let others = case % 2 == 1;
        let config = wasm_smith::Config {
            max_memories: 1,
            max_instructions: 200,
            gc_enabled: others,
            relaxed_simd_enabled: others,
            memory64_enabled: others,
            extended_const_enabled: others,
            wide_arithmetic_enabled: others,
            compact_imports_enabled: false,
            ..wasm_smith::Config::default()
        };
        if let Ok(module) = wasm_smith::Module::new(config, &mut Unstructured::new(&entropy)) {
            modules.push(module.to_bytes());
        }
    }
    (modules, random)
}
