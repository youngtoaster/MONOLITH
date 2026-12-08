// Prevents additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
    #[cfg(target_os = "windows")]
    if args.get(1).map(String::as_str) == Some("--host-plugin") {
        std::process::exit(if monolith_daw_lib::plugins::worker::run().is_ok() { 0 } else { 1 });
    }
    if args.len() >= 3 && args[1] == "--probe-plugin" {
        let target = std::path::Path::new(&args[2]);
        match monolith_daw_lib::plugins::host::probe_module_direct(target) {
            Ok(list) => {
                if let Ok(json) = serde_json::to_string(&list) {
                    println!("{}", json);
                }
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!("{}", err);
                std::process::exit(1);
            }
        }
    }
    monolith_daw_lib::run();
}
