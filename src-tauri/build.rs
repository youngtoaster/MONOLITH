fn main() {
    for name in [
        "MONOLITH_BUILD_STUDIO_BETA",
        "MONOLITH_BUILD_DISCORD_SOCIAL",
        "MONOLITH_DISCORD_APPLICATION_ID",
        "MONOLITH_DISCORD_BRIDGE_SHA256",
        "MONOLITH_DISCORD_RUNTIME_SHA256",
    ] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    tauri_build::build();
}
