fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("android") {
        return;
    }
    println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
    println!("cargo:rustc-link-arg-cdylib=-Wl,-z,common-page-size=16384");
    let guest = tauri_build::InlinedPlugin::new().commands(&[
        "get_lan_native_capability",
        "lan_connect",
        "lan_poll",
        "lan_send",
        "lan_stop",
    ]);
    // Generate ACL permission definitions for validation, but the runtime
    // plugin is absent without the debug-only feature and the stock ACL
    // never selects it.
    let nearby = tauri_build::InlinedPlugin::new().commands(&[
        "nearby_capability", "nearby_start", "nearby_poll", "nearby_stop",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new()
        .plugin("studio-link", guest)
        .plugin("studio-nearby", nearby))
        .expect("build MonoLink application permissions");
}
