use std::env;
use std::path::Path;

fn main() {
    let mut cpp = cc::Build::new();
    cpp.cpp(true).file("text.cpp").warnings_into_errors(true);
    if env::var("HOST") == env::var("TARGET") {
        cpp.compile("text");
        return;
    }
    let bin = Path::new(&env::var("WASI_SDK_PATH").unwrap()).join("bin");
    let compiler = cpp.get_compiler();
    assert_eq!(compiler.path(), bin.join("clang++"));
    assert_eq!(cpp.get_archiver().get_program(), bin.join("llvm-ar"));
    assert_eq!(cpp.get_ranlib().get_program(), bin.join("llvm-ranlib"));
    let args = compiler.args().iter().map(|arg| arg.to_str().unwrap());
    let root = format!("--sysroot={}", env::var("WAFFLE_C_SYSROOT").unwrap());
    for flag in [
        "--target=wasm32-wasip1",
        &root,
        "-fno-exceptions",
        "-disable-red-zone",
        "-wasm-enable-sjlj",
    ] {
        assert!(args.clone().any(|arg| arg == flag), "missing {flag}");
    }
    cc::Build::new().file("clocks.c").compile("clocks");
    if env::var_os("CARGO_FEATURE_CONFLICT").is_some() {
        cpp.cargo_metadata(false).compile("c++");
        println!(
            "cargo::rustc-link-search=native={}",
            env::var("OUT_DIR").unwrap()
        );
        println!("cargo::rustc-link-lib=static:+bundle=c++");
        return;
    }
    cpp.compile("text");
}
