fn main() {
    println!("cargo:rerun-if-env-changed=MONOLITH_BUILD_WINDOWS_PREVIEW");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        // CPAL's static Oboe objects require the NDK C++ ABI as well as
        // libc++. Oboe supplies c++_static but not c++abi. Link both archives
        // as a group and reject unresolved symbols at JNI link time, rather
        // than letting Android's loader crash after an apparently good build.
        println!("cargo:rustc-link-arg-cdylib=-Wl,--start-group,-lc++_static,-lc++abi,--end-group");
        println!("cargo:rustc-link-arg-cdylib=-Wl,--no-undefined");

        // NDK r27 defaults to 4 KB segments. Align the final JNI library for
        // native launch on both 4 KB and 16 KB Android devices.
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,common-page-size=16384");
    }
    tauri_build::build();
}
