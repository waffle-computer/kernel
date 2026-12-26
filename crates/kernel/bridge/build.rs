fn main() {
    // As in `core`: with a single `static` there is no module.
    let arguments = [
        "--import-memory=program,memory",
        // The one for a program that has its memory alone is made from this, see `kernel/core/load.ts`.
        "--shared-memory",
        "--max-memory=4294967296",
        "--no-check-features",
        "--global-base=65536",
        "--initial-memory=65536",
        "--export=current",
        "-zstack-size=0",
    ];
    // The one for lanes has no net, see `counts` in `turns`.
    let own: &[&str] = match std::env::var_os("CARGO_FEATURE_LANE") {
        Some(_) => &["--export=apart"],
        None => &["--export=known", "--export=cut_off"],
    };
    for argument in arguments.iter().chain(own) {
        println!("cargo::rustc-link-arg-cdylib={argument}");
    }
}
