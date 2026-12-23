//! Keeps the programs these tests synthesize companions for, so that CI can build the same
//! companions with the `wafflify.wasm` a page loads (`tools/wafflify-companions.ts`).

use sha2::{Digest, Sha256};
use std::path::Path;
use wafflify::lazy::{self, LazyError, SynthesisOptions, SynthesizedCompanion, TargetOrdinals};

/// A directory that gets every distinct program. It has to exist.
const INPUTS: &str = "WAFFLIFY_COMPANION_INPUTS";

/// [`lazy::synthesize_companion`], after recording the program if a run asks for it.
pub fn synthesize_companion(
    main: &[u8],
    targets: TargetOrdinals<'_>,
    options: &SynthesisOptions,
) -> Result<SynthesizedCompanion, LazyError> {
    if let Some(directory) = std::env::var_os(INPUTS) {
        let name = format!("{:x}.wasm", Sha256::digest(main));
        std::fs::write(Path::new(&directory).join(name), main).expect("record the program");
    }
    lazy::synthesize_companion(main, targets, options)
}
