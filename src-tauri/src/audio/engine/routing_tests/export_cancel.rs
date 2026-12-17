//! A real compact render, two files and forced private spill. The sole mock
//! is a subscriber pressing Cancel when the selected milestone arrives.
use super::*;
use crate::audio::export::{
    job::{CancelReply, ExportJobs, Stage},
    render_job,
};
use std::fs;
use std::sync::{Arc, Mutex};

#[test]
fn stop_before_publication_or_show_the_complete_result() {
    let root = temp_path("cancel-export");
    let scratch = root.join("temp");
    let destination = root.join("deliveries");
    let (engine, _) = test_engine();
    let mut mix = session(&root, false, false);
    mix.regions.clear();
    mix.tracks.push(channel(4, "audio", "other", None));
    mix.loop_start_beat = 0.;
    mix.loop_end_beat = 1.;
    let mut req = bounce(mix);
    req.scope = ExportScope::TrackStems;
    req.output_dir = destination.to_string_lossy().into_owned();
    req.base_name = "Take".into();
    fs::create_dir_all(destination.join("Take_Track_Stems")).unwrap();
    let keep = destination.join("Take_Track_Stems/Take_STEM_other.wav");
    fs::write(&keep, b"prior audio").unwrap();
    let jobs = ExportJobs::default();
    for when in ["preparing", "rendering", "second file", "publishing"] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sender = events.clone();
        let registry = jobs.clone();
        let job = jobs
            .start("studio", move |p| {
                sender.lock().unwrap().push(p.step);
                let request = match p.step {
                    Stage::Preparing => when == "preparing",
                    Stage::Rendering { percent } => when == "rendering" && percent >= 50,
                    Stage::Encoding { file, .. } => when == "second file" && file == 2,
                    Stage::Publishing => when == "publishing",
                };
                if request {
                    let reply = registry.cancel("studio", &p.job_id).unwrap();
                    assert_eq!(
                        reply,
                        if when == "publishing" {
                            CancelReply::Publishing
                        } else {
                            CancelReply::Requested
                        }
                    );
                }
            })
            .unwrap();
        let rendered = render_job(&engine, req.clone(), 0, &scratch, &job);
        let result = job.finish(rendered).unwrap();
        let log = events.lock().unwrap();
        assert_eq!(log.first(), Some(&Stage::Preparing));
        if when != "publishing" {
            assert!(result.is_none());
            assert!(!log.contains(&Stage::Publishing));
            assert_eq!(fs::read_dir(&destination).unwrap().count(), 1);
        } else {
            let published = result.unwrap();
            assert_eq!(published.files.len(), 2);
            assert_eq!(log.last(), Some(&Stage::Publishing));
            assert!(log.contains(&Stage::Encoding { file: 2, total: 2 }));
            let values: Vec<_> = log
                .iter()
                .filter_map(|s| match s {
                    Stage::Rendering { percent } => Some(*percent),
                    _ => None,
                })
                .collect();
            assert_eq!(values.first(), Some(&0));
            assert_eq!(values.last(), Some(&100));
            assert!(values.len() <= 101 && values.windows(2).all(|w| w[1] > w[0]));
            assert!(published
                .files
                .iter()
                .all(|path| std::path::Path::new(path).is_file()));
            assert_eq!(fs::read_dir(&destination).unwrap().count(), 2);
        }
        if scratch.exists() {
            assert_eq!(fs::read_dir(&scratch).unwrap().count(), 0);
        }
        assert_eq!(fs::read(&keep).unwrap(), b"prior audio");
    }
    fs::remove_dir_all(root).unwrap();
}
