fn main() {
    // Node resolves the N-API symbols at load time; only the addon build needs the linker flags.
    if std::env::var_os("CARGO_FEATURE_NAPI").is_some() {
        napi_build::setup();
    }
}
