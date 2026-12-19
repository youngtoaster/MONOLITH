//! Privacy and schema checks at the native boundary, independent of WebView.
use crate::lifecycle::{Direction, LinkRole};
use serde_json::Value;
use std::collections::HashSet;

const SAFE_MAX: u64 = 9_007_199_254_740_991;
const MAX_SEEK_BEAT: f64 = 1_000_000.;
const COMMANDS: [&str; 9] = [
    "select-track",
    "set-tempo",
    "set-track-mute",
    "set-track-solo",
    "set-track-volume",
    "play",
    "pause",
    "stop",
    "seek",
];

fn fields(v: &Value, names: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|o| o.len() == names.len() && names.iter().all(|k| o.contains_key(*k)))
}
fn id(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        (1..=64).contains(&s.len())
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    })
}
fn alias(v: &Value, prefix: char) -> bool {
    v.as_str()
        .and_then(|s| s.strip_prefix(prefix))
        .is_some_and(|s| {
            (1..=4).contains(&s.len())
                && !s.starts_with('0')
                && s.bytes().all(|c| c.is_ascii_digit())
        })
}
fn label(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.trim() == s
            && s.encode_utf16().count() <= 48
            && !s.chars().any(|c| {
                c.is_control()
                    || matches!(c,
            '\\'|'/'|':'|'\u{200b}'..='\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2060}'..='\u{206f}')
            })
    })
}
fn color(v: &Value) -> bool {
    v.as_str()
        .and_then(|s| s.strip_prefix('#'))
        .is_some_and(|s| s.len() == 6 && s.bytes().all(|c| c.is_ascii_hexdigit()))
}
fn number(v: &Value, lo: f64, hi: f64) -> bool {
    v.as_f64()
        .is_some_and(|n| n.is_finite() && (lo..=hi).contains(&n))
}
fn whole(v: &Value, lo: u64, hi: u64) -> bool {
    v.as_u64().is_some_and(|n| (lo..=hi).contains(&n))
}
fn one(v: &Value, values: &[&str]) -> bool {
    v.as_str().is_some_and(|s| values.contains(&s))
}
fn command(v: &Value) -> bool {
    match v["kind"].as_str() {
        Some("select-track") => fields(v, &["kind", "trackId"]) && alias(&v["trackId"], 't'),
        Some("set-tempo") => fields(v, &["kind", "bpm"]) && number(&v["bpm"], 40., 260.),
        Some("set-track-mute" | "set-track-solo") => {
            fields(v, &["kind", "trackId", "value"])
                && alias(&v["trackId"], 't')
                && v["value"].is_boolean()
        }
        Some("set-track-volume") => {
            fields(v, &["kind", "trackId", "db"])
                && alias(&v["trackId"], 't')
                && number(&v["db"], -72., 6.)
        }
        Some("play" | "pause" | "stop") => fields(v, &["kind"]),
        Some("seek") => fields(v, &["kind", "beat"]) && number(&v["beat"], 0., MAX_SEEK_BEAT),
        _ => false,
    }
}
fn projection(v: &Value) -> bool {
    if !fields(
        v,
        &[
            "title",
            "bpm",
            "timeSigNum",
            "timeSigDen",
            "totalBars",
            "playing",
            "selectedTrackId",
            "tracks",
            "regions",
            "writable",
            "truncated",
            "capabilities",
        ],
    ) || !label(&v["title"])
        || !number(&v["bpm"], 40., 260.)
        || !whole(&v["timeSigNum"], 1, 64)
        || !whole(&v["timeSigDen"], 1, 64)
        || !whole(&v["totalBars"], 1, 1_000_000)
        || !v["playing"].is_boolean()
        || !v["writable"].is_boolean()
        || !v["truncated"].is_boolean()
    {
        return false;
    }
    let (Some(tracks), Some(regions), Some(caps)) = (
        v["tracks"].as_array(),
        v["regions"].as_array(),
        v["capabilities"].as_array(),
    ) else {
        return false;
    };
    if tracks.len() > 64 || regions.len() > 128 || caps.len() > COMMANDS.len() {
        return false;
    }
    let mut unique = HashSet::new();
    if !caps
        .iter()
        .all(|c| one(c, &COMMANDS) && unique.insert(c.as_str()))
    {
        return false;
    }
    let mut ids = HashSet::new();
    for t in tracks {
        if !fields(
            t,
            &["id", "name", "kind", "color", "mute", "solo", "faderDb"],
        ) || !alias(&t["id"], 't')
            || !ids.insert(t["id"].as_str())
            || !label(&t["name"])
            || !color(&t["color"])
            || !one(&t["kind"], &["audio", "midi", "aux", "vca", "master"])
            || !t["mute"].is_boolean()
            || !t["solo"].is_boolean()
            || !number(&t["faderDb"], -72., 6.)
        {
            return false;
        }
    }
    if !v["selectedTrackId"].is_null() && !ids.contains(&v["selectedTrackId"].as_str()) {
        return false;
    }
    unique.clear();
    for r in regions {
        if !fields(
            r,
            &[
                "id",
                "trackId",
                "name",
                "kind",
                "color",
                "startBeat",
                "durationBeats",
            ],
        ) || !alias(&r["id"], 'r')
            || !unique.insert(r["id"].as_str())
            || !ids.contains(&r["trackId"].as_str())
            || !label(&r["name"])
            || !color(&r["color"])
            || !one(&r["kind"], &["audio", "midi"])
            || !number(&r["startBeat"], 0., 1_000_000.)
            || !number(
                &r["durationBeats"],
                0.,
                1_000_000. - r["startBeat"].as_f64().unwrap_or(1_000_000.),
            )
        {
            return false;
        }
    }
    true
}
pub fn allowed(role: LinkRole, direction: Direction, p: &Value) -> bool {
    if p["version"].as_u64() != Some(1)
        || !id(&p["sessionId"])
        || !whole(&p["revision"], 1, SAFE_MAX)
    {
        return false;
    }
    let host_to_guest = matches!(
        (role, direction),
        (LinkRole::Host, Direction::Outbound) | (LinkRole::Guest, Direction::Inbound)
    );
    match (host_to_guest, p["type"].as_str()) {
        (true, Some("session")) => {
            fields(p, &["version", "type", "sessionId", "revision", "session"])
                && projection(&p["session"])
        }
        (true, Some("result")) => {
            fields(
                p,
                &[
                    "version",
                    "type",
                    "sessionId",
                    "revision",
                    "commandId",
                    "status",
                ],
            ) && id(&p["commandId"])
                && one(&p["status"], &["applied", "stale", "rejected"])
        }
        (false, Some("command")) => {
            fields(
                p,
                &[
                    "version",
                    "type",
                    "sessionId",
                    "revision",
                    "commandId",
                    "command",
                ],
            ) && id(&p["commandId"])
                && command(&p["command"])
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn snapshot() -> Value {
        json!({"version":1,"type":"session","sessionId":"session-1","revision":1,"session":{
            "title":"Writing 🎹","bpm":120,"timeSigNum":4,"timeSigDen":4,"totalBars":8,"playing":false,
            "selectedTrackId":"t2","tracks":[{"id":"t2","name":"Bass","kind":"audio","color":"#572AAB",
            "mute":false,"solo":false,"faderDb":-5.2}],
            "regions":[{"id":"r1","trackId":"t2","name":"Take","kind":"audio","color":"#572AAB",
            "startBeat":0,"durationBeats":4}],"writable":true,"truncated":false,"capabilities":["select-track"]}})
    }
    #[test]
    fn only_expected_payload_direction_and_operations() {
        let view = snapshot();
        assert!(allowed(LinkRole::Host, Direction::Outbound, &view));
        assert!(allowed(LinkRole::Guest, Direction::Inbound, &view));
        assert!(!allowed(LinkRole::Guest, Direction::Outbound, &view));
        let cmd = json!({"version":1,"type":"command","sessionId":"session-1","revision":1,"commandId":"a",
            "command":{"kind":"set-track-volume","trackId":"t2","db":-6.2}});
        assert!(allowed(LinkRole::Guest, Direction::Outbound, &cmd));
        assert!(allowed(LinkRole::Host, Direction::Inbound, &cmd));
        assert!(!allowed(LinkRole::Host, Direction::Outbound, &cmd));
        let mut malicious = cmd;
        malicious["command"]["kind"] = json!("seek");
        assert!(!allowed(LinkRole::Host, Direction::Inbound, &malicious));
    }
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Fixture {
        command_base: Value,
        command_cases: Vec<(String, bool, Value)>,
        session_base: Value,
        capability_cases: Vec<(String, bool, Vec<String>)>,
    }

    #[test]
    fn shares_absolute_transport_fixture_with_typescript() {
        let fixture: Fixture =
            serde_json::from_str(include_str!("../tests/fixtures/transport-wire-v1.json")).unwrap();
        for (name, expected, command) in fixture.command_cases {
            let mut message = fixture.command_base.clone();
            message["command"] = command;
            assert_eq!(
                allowed(LinkRole::Guest, Direction::Outbound, &message),
                expected,
                "{name} on guest"
            );
            assert_eq!(
                allowed(LinkRole::Host, Direction::Inbound, &message),
                expected,
                "{name} on host"
            );
            assert!(
                !allowed(LinkRole::Host, Direction::Outbound, &message),
                "{name} in wrong direction"
            );
        }
        for (name, expected, capabilities) in fixture.capability_cases {
            let mut message = fixture.session_base.clone();
            message["session"]["capabilities"] = json!(capabilities);
            assert_eq!(
                allowed(LinkRole::Host, Direction::Outbound, &message),
                expected,
                "{name} on host"
            );
            assert_eq!(
                allowed(LinkRole::Guest, Direction::Inbound, &message),
                expected,
                "{name} on guest"
            );
            assert!(
                !allowed(LinkRole::Guest, Direction::Outbound, &message),
                "{name} in wrong direction"
            );
        }
    }

    #[test]
    fn rejects_raw_paths_metadata_limits_and_ambiguous_aliases() {
        let mut raw = snapshot();
        raw["session"]["tracks"][0]["filePath"] = json!("/private/recording.wav");
        assert!(!allowed(LinkRole::Host, Direction::Outbound, &raw));
        let mut title = snapshot();
        title["session"]["title"] = json!("C:\\Private\\Mix");
        assert!(!allowed(LinkRole::Host, Direction::Outbound, &title));
        let mut dangling = snapshot();
        dangling["session"]["regions"][0]["trackId"] = json!("t3");
        assert!(!allowed(LinkRole::Host, Direction::Outbound, &dangling));
        let mut duplicate = snapshot();
        let repeated = duplicate["session"]["tracks"][0].clone();
        duplicate["session"]["tracks"]
            .as_array_mut()
            .unwrap()
            .push(repeated);
        assert!(!allowed(LinkRole::Host, Direction::Outbound, &duplicate));
        let mut clock = snapshot();
        clock["revision"] = json!(9_007_199_254_740_992u64);
        assert!(!allowed(LinkRole::Host, Direction::Outbound, &clock));
    }
}
