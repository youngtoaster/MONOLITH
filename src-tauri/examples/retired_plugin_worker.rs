//! Windows integration test: the real CLAP worker must exit when its track rack disappears.
#[cfg(target_os = "windows")]
mod native {
    use monolith_daw_lib::audio::{
        engine::{AudioDeviceConfig, AudioEngineHandle, EngineCommand, EngineTrackSpec, MixSessionSyncPayload},
        synth::SynthPatch,
    };
    use monolith_daw_lib::dsp::plugins::{PluginSlotConfig, ProcessingMode, StockPluginKind};
    use monolith_daw_lib::plugins::{
        host::PluginFormat,
        instance::{get_live_slot_instance, list_slot_parameters, set_slot_parameter, ExternalPluginSpec},
        worker,
    };
    use std::path::PathBuf;
    use std::sync::{atomic::{AtomicU32, Ordering}, Arc};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };

    const SLOT: &str = "long-project:trailing-gain";
    const PID_PARAM: u32 = 9;

    struct Process(HANDLE);

    impl Process {
        fn observe(pid: u32) -> Self {
            // Retain the exact process identity even if the OS recycles its PID.
            let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
            assert!(!handle.is_null(), "open CLAP worker {pid}: {}", std::io::Error::last_os_error());
            Self(handle)
        }

        fn wait(&self, timeout_ms: u32) -> u32 {
            unsafe { WaitForSingleObject(self.0, timeout_ms) }
        }
    }

    impl Drop for Process {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0); }
        }
    }

    fn session(path: &str, track_count: usize, fixture: &str) -> MixSessionSyncPayload {
        let tracks = (0..track_count).map(|i| EngineTrackSpec {
            id: format!("track-{i}"),
            index: i,
            kind: "audio".into(),
            trim_db: 0., fader_db: 0., pan: 0., mute: false, solo: false, solo_safe: false,
            record_arm: false, input_monitor: false, phase_invert: false,
            output_bus_index: None, group_id: None, vca_target_group: None,
            synth_patch: SynthPatch::AnalogPad, automation_enabled: false,
            automation_points: vec![], sends: vec![],
            inserts: if i == 2 {
                vec![PluginSlotConfig {
                    id: SLOT.into(), kind: StockPluginKind::External, bypass: false,
                    mode: ProcessingMode::Stereo, sidechain_track_index: None, params: Default::default(),
                    eq_bands: vec![],
                    external: Some(ExternalPluginSpec {
                        uid: "gain".into(), path: fixture.into(), format: PluginFormat::Clap,
                        name: "Retirement Test Gain".into(),
                        state_chunk_b64: String::new(), param_overrides: Default::default(),
                    }),
                }]
            } else {
                vec![]
            },
        }).collect();
        MixSessionSyncPayload {
            logic_monitor: false, bundle_dir: Some(path.into()), bpm: 120., time_sig_num: 4,
            loop_enabled: false, loop_start_beat: 0., loop_end_beat: 4., metronome_enabled: None,
            midi_track_keys: vec![], tracks, regions: vec![], reference: None,
        }
    }

    fn synchronize(engine: &AudioEngineHandle, graph: MixSessionSyncPayload) {
        engine.sync_session(graph).expect("prepare graph");
        let status = Arc::new(AtomicU32::new(0));
        engine.cmd_tx.try_send(EngineCommand::ConfirmSession(status.clone())).expect("queue callback marker");
        let deadline = Instant::now() + Duration::from_secs(5);
        // 1 = device callback, 2 = exact same callback on the fallback clock.
        while status.load(Ordering::Acquire) == 0 {
            assert!(Instant::now() < deadline, "audio callback did not consume graph");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    fn worker_pid(engine: &AudioEngineHandle) -> u32 {
        let parameters = list_slot_parameters(SLOT, None, engine.current_sample_rate() as f64)
            .expect("read synthetic CLAP parameters");
        let identity = parameters.iter().find(|p| p.id == PID_PARAM).expect("synthetic worker PID");
        assert!(identity.read_only);
        (identity.value_normalized * u32::MAX as f64).round() as u32
    }

    pub fn run() {
        if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--host-plugin")) {
            worker::run().expect("host synthetic plug-in");
            return;
        }
        let fixture = PathBuf::from(std::env::args_os().nth(1).expect("supply tests/plugin-host fixture.clap"))
            .canonicalize().expect("locate synthetic plug-in");
        let fixture = fixture.to_str().expect("UTF-8 fixture path");
        let engine = AudioEngineHandle::init(AudioDeviceConfig { direct_monitoring: false, ..Default::default() });
        synchronize(&engine, session("Long.mono", 3, fixture));
        let pid = worker_pid(&engine);
        let process = Process::observe(pid);
        assert_eq!(process.wait(0), WAIT_TIMEOUT);

        set_slot_parameter(SLOT, 7, 0.625).expect("adjust the live gain");
        synchronize(&engine, session("Long.mono", 3, fixture));
        assert_eq!(worker_pid(&engine), pid, "a same-slot refresh must not replace the worker");
        {
            let host = get_live_slot_instance(SLOT).expect("the retained worker is available");
            let mut l = [0.5; 16];
            let mut r = [-0.25; 16];
            host.process_audio_blocking(&mut l, &mut r, 120.);
            assert_eq!(l, [0.625; 16]);
            assert_eq!(r, [-0.3125; 16]);
        }
        assert_eq!(process.wait(0), WAIT_TIMEOUT);

        synchronize(&engine, session("Short.mono", 1, fixture));
        assert!(get_live_slot_instance(SLOT).is_none(), "old slot is still registered");
        assert_eq!(
            process.wait(5000), WAIT_OBJECT_0,
            "CLAP worker {pid} outlived a shorter graph after its callback accepted the swap",
        );
        println!("Same-slot refresh kept worker {pid} and its live gain; shorter graph retired that worker.");
        engine.shutdown();
    }
}

fn main() {
    #[cfg(target_os = "windows")]
    native::run();
    #[cfg(not(target_os = "windows"))]
    eprintln!("The native CLAP worker lifetime check requires Windows.");
}
