fn main() {
    println!("cargo:rerun-if-env-changed=MONOLITH_BUILD_WINDOWS_PREVIEW");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        // NDK r27 defaults to 4 KB segments. Align the final JNI library for
        // native launch on both 4 KB and 16 KB Android devices.
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,common-page-size=16384");
    }
    tauri_build::build();
}
