//! The `validate` command, run through the built binary.

use std::path::{Path, PathBuf};
use std::process::Command;

fn write(name: &str, wat: &str) -> PathBuf {
    let path = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    std::fs::write(&path, wat::parse_str(wat).expect("the fixture parses")).expect("fixture");
    path
}

/// Whether the command succeeded, and what it printed to standard output and standard error.
fn validate(inputs: &[&Path]) -> (bool, String, String) {
    let run = Command::new(env!("CARGO_BIN_EXE_wafflify"))
        .arg("validate")
        .args(inputs)
        .arg("--json")
        .output()
        .expect("the command runs");
    let text = |bytes| String::from_utf8(bytes).expect("UTF-8");
    (run.status.success(), text(run.stdout), text(run.stderr))
}

#[test]
fn refuses_what_wafflify_does_not_admit() {
    let admitted = write(
        "admitted.wasm",
        "(module (func (param v128) (return_call 0 (local.get 0))))",
    );
    let struct_type = write("struct.wasm", "(module (type (struct)))");

    let (valid, output, _) = validate(&[&admitted, &admitted]);
    assert!(valid);
    let output: serde_json::Value = serde_json::from_str(&output).expect("JSON");
    assert_eq!(output, serde_json::json!({ "valid": 2 }));

    let (valid, _, message) = validate(&[&admitted, &struct_type]);
    assert!(!valid);
    assert!(message.contains("struct.wasm: "), "{message}");
}

#[test]
fn needs_an_input() {
    let (valid, _, message) = validate(&[]);
    assert!(!valid);
    assert!(
        message.contains("validate needs an input module"),
        "{message}"
    );
}
