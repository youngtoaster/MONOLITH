fn main() {
    println!("cargo:rerun-if-env-changed=MONOLITH_BUILD_WINDOWS_PREVIEW");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        // NDK r27 defaults to 4 KB segments. Align the final JNI library for
        // native launch on both 4 KB and 16 KB Android devices.
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,common-page-size=16384");
    }
    let studio_link = tauri_build::InlinedPlugin::new().commands(&[
        "get_lan_native_capability",
        "lan_list_private_interfaces",
        "lan_start_host",
        "lan_connect",
        "lan_approve_peer",
        "lan_poll",
        "lan_send",
        "lan_stop",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().plugin("studio-link", studio_link))
        .expect("build Tauri application permissions");
}
