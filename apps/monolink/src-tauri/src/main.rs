fn main() {
    #[cfg(target_os = "android")]
    monolink_lib::run();
}
