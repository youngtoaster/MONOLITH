// No production CLI, package, DAW project, credential, or Android pairing path.
#[cfg(not(all(windows, debug_assertions)))]
compile_error!("The standalone MONOLINK discovery proof requires debug Windows.");

#[cfg(all(windows, debug_assertions))]
fn main() {
    if monolith_lan_transport::windows::nearby_windows_qa::run().is_err() {
        eprintln!("QA stopped: discovery or withdrawal not confirmed. Do not reuse this run.");
        std::process::exit(1);
    }
}
