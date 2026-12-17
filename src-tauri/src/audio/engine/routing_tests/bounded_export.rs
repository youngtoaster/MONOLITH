//! Exercise actual DSP, scratch and publication without large allocations.
use super::*;
use crate::audio::export::render_with_budget;
use std::fs;

#[test]
fn spilled_stems_follow_solo_and_match_complete_in_memory_publication() {
    let root = temp_path("disk-stems");
    let scratch = root.join("temp");
    let memory = root.join("memory");
    let disk = root.join("disk");
    let (engine, _) = test_engine();
    engine.cache_decoded_audio(
        &root,
        "voice.wav",
        DecodedAudio {
            sample_rate: SR,
            left: vec![0.5; 2048],
            right: vec![-0.25; 2048],
            duration_seconds: 2048.0 / SR as f64,
        },
    );
    let mut mix = session(&root, true, false);
    mix.tracks[1].solo = true;
    mix.tracks[0].id = "Vox/Lead".into();
    mix.tracks.push(channel(4, "audio", "vox:lead", None));
    let mut other = mix.regions[0].clone();
    other.id = "other".into();
    other.track_index = 4;
    mix.regions.push(other);
    for scope in [
        ExportScope::MasterMix,
        ExportScope::TrackStems,
        ExportScope::BusStems,
    ] {
        let mut request = bounce(mix.clone());
        request.scope = scope;
        request.output_dir = memory.to_string_lossy().into_owned();
        let a = render_and_export(&engine, request.clone()).unwrap();
        request.output_dir = disk.to_string_lossy().into_owned();
        let b = render_with_budget(&engine, request.clone(), 0, &scratch).unwrap();
        let c = render_with_budget(&engine, request, 0, &scratch).unwrap();
        assert_eq!(a.files.len(), b.files.len());
        assert_eq!(b.files.len(), c.files.len());
        assert!(b.files.iter().all(|p| !c.files.contains(p)));
        assert_eq!(a.true_peak_dbtp, b.true_peak_dbtp);
        for ((first, second), third) in a.files.iter().zip(&b.files).zip(&c.files) {
            let expected = fs::read(first).unwrap();
            assert!(expected == fs::read(second).unwrap());
            assert!(expected == fs::read(third).unwrap());
        }
        assert_eq!(fs::read_dir(&scratch).unwrap().count(), 0);
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn impossible_duration_and_inaccessible_scratch_do_not_create_destinations() {
    let root = temp_path("disk-refusal");
    fs::create_dir(&root).unwrap();
    let scratch = root.join("keep.wav");
    fs::write(&scratch, b"existing recording").unwrap();
    let destination = root.join("outputs");
    let (engine, _) = test_engine();
    let mut mix = session(&root, false, false);
    mix.regions[0].duration_beats = 1.0e12;
    let mut req = bounce(mix);
    req.output_dir = destination.to_string_lossy().into_owned();
    // Checked before even decoding the intentionally absent source.
    let err = render_with_budget(&engine, req.clone(), 0, &scratch).unwrap_err();
    assert!(err.contains("4 GiB") && err.contains("FLAC"));
    req.session.as_mut().unwrap().regions.clear();
    let err = render_with_budget(&engine, req, 0, &scratch).unwrap_err();
    assert!(err.contains("temporary") && err.contains("No export published"));
    assert_eq!(fs::read(&scratch).unwrap(), b"existing recording");
    assert!(!destination.exists());
    fs::remove_dir_all(root).unwrap();
}
