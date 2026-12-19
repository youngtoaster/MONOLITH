//! Opaque local IPC identifiers. Neither renderer selections nor approvals
//! carry a Windows LUID, Android handle, native run or peer number.
use crate::{
    denied,
    lifecycle::{Event, Phase, PollBatch, StopReason},
    new_token,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io,
    net::Ipv4Addr,
    time::{Duration, Instant},
};

const SELECTION_TTL: Duration = Duration::from_secs(30);
const MAX_INTERFACES: usize = 32;

fn token() -> io::Result<String> {
    Ok(URL_SAFE_NO_PAD.encode(new_token()?))
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub selection_id: String,
    pub label: String,
    pub address: Ipv4Addr,
    pub prefix: u8,
}
struct CachedSelection {
    owner: String,
    native_id: String,
    expires: Instant,
}
struct Active {
    owner: String,
    external_id: String,
    native_id: u64,
    approval: Option<(u64, String)>,
    pending_consumed: bool,
    lease: Option<String>,
    revoked: bool,
}
#[derive(Default)]
pub struct LeaseBook {
    selections: BTreeMap<String, CachedSelection>,
    active: Option<Active>,
}
impl LeaseBook {
    pub fn give_selections(
        &mut self,
        owner: &str,
        candidates: impl IntoIterator<Item = (String, String, Ipv4Addr, u8)>,
    ) -> io::Result<Vec<Selection>> {
        let expires = Instant::now() + SELECTION_TTL;
        self.selections.clear();
        let mut out = vec![];
        for (native_id, label, address, prefix) in candidates.into_iter().take(MAX_INTERFACES) {
            crate::PrivateInterface::selected(address, prefix)?;
            let id = token()?;
            self.selections.insert(
                id.clone(),
                CachedSelection {
                    owner: owner.to_owned(),
                    native_id,
                    expires,
                },
            );
            out.push(Selection {
                selection_id: id,
                label,
                address,
                prefix,
            });
        }
        Ok(out)
    }
    pub fn take_selection(&mut self, owner: &str, id: &str) -> io::Result<String> {
        self.selections
            .retain(|_, entry| entry.expires > Instant::now());
        if !self.selections.get(id).is_some_and(|s| s.owner == owner) {
            return Err(denied());
        }
        self.selections
            .remove(id)
            .map(|s| s.native_id)
            .ok_or_else(denied)
    }
    pub fn publish_run(&mut self, owner: &str, native_id: u64) -> io::Result<String> {
        let external_id = token()?;
        self.active = Some(Active {
            owner: owner.to_owned(),
            external_id: external_id.clone(),
            native_id,
            approval: None,
            pending_consumed: false,
            lease: None,
            revoked: false,
        });
        self.selections.clear();
        Ok(external_id)
    }
    fn active(&mut self, owner: &str, run_id: &str) -> io::Result<&mut Active> {
        self.active
            .as_mut()
            .filter(|a| a.owner == owner && a.external_id == run_id)
            .ok_or_else(denied)
    }
    pub fn native_run(&mut self, owner: &str, run_id: &str) -> io::Result<u64> {
        self.active(owner, run_id).map(|active| active.native_id)
    }
    pub fn approve_reference(
        &mut self,
        owner: &str,
        run_id: &str,
        peer_id: &str,
    ) -> io::Result<(u64, u64)> {
        let active = self.active(owner, run_id)?;
        if active.revoked
            || active.pending_consumed
            || !active
                .approval
                .as_ref()
                .is_some_and(|(_, id)| id == peer_id)
        {
            return Err(denied());
        }
        active.pending_consumed = true;
        let (native_peer, _) = active.approval.take().ok_or_else(denied)?;
        Ok((active.native_id, native_peer))
    }
    pub fn send_reference(&mut self, owner: &str, run_id: &str, lease_id: &str) -> io::Result<u64> {
        let active = self.active(owner, run_id)?;
        if active.revoked || active.lease.as_deref() != Some(lease_id) {
            return Err(denied());
        }
        Ok(active.native_id)
    }
    pub fn revoke(&mut self) {
        self.selections.clear();
        if let Some(active) = self.active.as_mut() {
            active.revoked = true;
            active.pending_consumed = true;
            active.approval = None;
            active.lease = None;
        }
    }
    pub fn map_poll(&mut self, owner: &str, run_id: &str, batch: PollBatch) -> io::Result<IpcPoll> {
        let active = self.active(owner, run_id)?;
        if batch.run_id != active.native_id {
            return Err(denied());
        }
        if active.revoked
            || batch.must_reset
            || batch.terminal.is_some()
            || batch.phase == Phase::Stopped
        {
            active.revoked = true;
            active.approval = None;
            active.pending_consumed = true;
            active.lease = None;
            return Ok(IpcPoll {
                run_id: run_id.to_owned(),
                phase: batch.phase,
                events: vec![],
                next_seq: batch.next_seq,
                terminal: batch.terminal,
                must_reset: true,
                lease_id: None,
            });
        }
        if batch.phase == Phase::Paired {
            active.approval = None;
            active.pending_consumed = true;
            if active.lease.is_none() {
                active.lease = Some(token()?);
            }
        }
        let mut events = vec![];
        for event in batch.events {
            let body = match event.event {
                Event::HostReady => Body::HostReady,
                Event::WaitingForApproval => Body::WaitingForApproval,
                Event::Paired => Body::Paired,
                Event::Payload { payload } => Body::Payload { payload },
                Event::PairRequest {
                    peer_id,
                    device_name,
                } => {
                    if active.pending_consumed {
                        continue;
                    }
                    if active.approval.is_none() {
                        active.approval = Some((peer_id, token()?));
                    }
                    let (native_peer, peer) = active.approval.as_ref().ok_or_else(denied)?;
                    if *native_peer != peer_id {
                        return Err(denied());
                    }
                    Body::PairRequest {
                        peer_id: peer.clone(),
                        device_name,
                    }
                }
            };
            events.push(IpcEvent {
                seq: event.seq,
                body,
            });
        }
        Ok(IpcPoll {
            run_id: run_id.to_owned(),
            phase: batch.phase,
            events,
            next_seq: batch.next_seq,
            terminal: batch.terminal,
            must_reset: false,
            lease_id: active.lease.clone(),
        })
    }
}
#[derive(Serialize)]
struct IpcEvent {
    seq: u64,
    #[serde(flatten)]
    body: Body,
}
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Body {
    HostReady,
    WaitingForApproval,
    Paired,
    PairRequest {
        #[serde(rename = "peerId")]
        peer_id: String,
        #[serde(rename = "deviceName")]
        device_name: String,
    },
    Payload {
        payload: Value,
    },
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcPoll {
    run_id: String,
    phase: Phase,
    events: Vec<IpcEvent>,
    next_seq: u64,
    terminal: Option<StopReason>,
    must_reset: bool,
    lease_id: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lifecycle::LoggedEvent;
    fn pending(id: u64, p: u64) -> PollBatch {
        PollBatch {
            run_id: id,
            phase: Phase::AwaitingApproval,
            events: vec![LoggedEvent {
                seq: 1,
                event: Event::PairRequest {
                    peer_id: p,
                    device_name: "Fold".into(),
                },
            }],
            next_seq: 1,
            terminal: None,
            must_reset: false,
        }
    }
    #[test]
    fn scopes_selection_and_approval_to_owner_and_run() {
        let mut b = LeaseBook::default();
        let choices = b
            .give_selections(
                "asset/main",
                vec![(
                    "native-LUID".into(),
                    "Wi-Fi".into(),
                    "192.168.0.10".parse().unwrap(),
                    24,
                )],
            )
            .unwrap();
        let id = &choices[0].selection_id;
        assert!(b.take_selection("remote/main", id).is_err());
        assert_eq!(b.take_selection("asset/main", id).unwrap(), "native-LUID");
        assert!(b.take_selection("asset/main", id).is_err());
        let run = b.publish_run("asset/main", 987).unwrap();
        assert!(b.native_run("remote/main", &run).is_err());
        let poll = b.map_poll("asset/main", &run, pending(987, 12345)).unwrap();
        assert!(!serde_json::to_string(&poll).unwrap().contains("12345"));
        let Body::PairRequest { peer_id, .. } = &poll.events[0].body else {
            panic!()
        };
        assert!(b.approve_reference("remote/main", &run, peer_id).is_err());
        assert!(b.approve_reference("asset/main", &run, "12345").is_err());
        assert_eq!(
            b.approve_reference("asset/main", &run, peer_id).unwrap(),
            (987, 12345)
        );
        assert!(b.approve_reference("asset/main", &run, peer_id).is_err());
        assert!(b
            .map_poll("asset/main", &run, pending(987, 12345))
            .unwrap()
            .events
            .is_empty());
    }
    #[test]
    fn lease_only_exists_after_approval_and_cannot_survive_revoke_or_swap() {
        let mut b = LeaseBook::default();
        let run = b.publish_run("asset/main", 5).unwrap();
        assert!(b.send_reference("asset/main", &run, "5").is_err());
        let approved = PollBatch {
            run_id: 5,
            phase: Phase::Paired,
            events: vec![],
            next_seq: 2,
            terminal: None,
            must_reset: false,
        };
        let id = b
            .map_poll("asset/main", &run, approved)
            .unwrap()
            .lease_id
            .unwrap();
        assert_eq!(b.send_reference("asset/main", &run, &id).unwrap(), 5);
        assert!(b.send_reference("remote/main", &run, &id).is_err());
        b.revoke();
        assert!(b.send_reference("asset/main", &run, &id).is_err());
        let new = b.publish_run("asset/main", 6).unwrap();
        assert!(b.native_run("asset/main", &run).is_err());
        assert!(b.send_reference("asset/main", &new, &id).is_err());
    }
}
