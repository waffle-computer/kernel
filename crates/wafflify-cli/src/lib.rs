//! Output shared by the two drivers. No command-line parsing or file access here.
#![forbid(unsafe_code)]

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wafflify::interrupt::Profile;
use wafflify::{Breach, OPTIMIZING_TIER_MAX_BODY_BYTES, Processed, abi};

/// Both drivers enforce the optimizing tier's cutoff before publishing the result. The program has
/// no names any more, so the message has the function's index, for which staging looks up the name.
pub fn check_cutoff(breaches: u32, largest: Option<Breach>) -> Result<(), String> {
    if breaches == 0 {
        return Ok(());
    }
    let body = largest.map_or_else(
        || String::from("a generated function"),
        |Breach { bytes, function }| format!("function {function} has a body of {bytes} bytes"),
    );
    Err(format!(
        "{body}, over the optimizing tier's cutoff of {OPTIMIZING_TIER_MAX_BODY_BYTES} bytes \
         ({breaches} such bodies). If wasm-opt has inlined other functions there, lower its \
         --one-caller-inline-max-function-size, which is `oneCallerInlineMaxNodes` of stageProgram"
    ))
}

/// What a prepared program carries (S4 §8.4): the tool revision that prepared it, its source and
/// output by size and SHA-256, the interrupt profile, the fork profile when the transform ran, and
/// where each output function came from, as `[output, source, count]` runs of function indices.
pub fn receipt_json(source: &[u8], processed: &Processed, profile: Profile) -> Value {
    let runs: Vec<[u32; 3]> = processed
        .functions
        .runs()
        .iter()
        .map(|run| [run.output, run.source, run.count])
        .collect();
    json!({
        "revision": wafflify::REVISION,
        "source": identity_json(source),
        "output": identity_json(&processed.bytes),
        "profile": profile.name(),
        "fork": processed.fork.as_ref().map(|_| abi::FORK_PROFILE),
        "functions": runs,
    })
}

fn identity_json(bytes: &[u8]) -> Value {
    let digest = Sha256::digest(bytes);
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    json!({ "bytes": bytes.len(), "sha256": hex })
}
