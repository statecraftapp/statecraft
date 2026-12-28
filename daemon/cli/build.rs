fn main() {
    // Windows MSVC defaults to a 1 MB main-thread stack (vs 8 MB on macOS/Linux).
    // Large async state machines in debug CLI builds overflow 1 MB; match the
    // 8 MB stack size used on Unix targets.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg=/STACK:8388608");
    }
}
