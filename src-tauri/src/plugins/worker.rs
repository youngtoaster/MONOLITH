//! One native process per external insert, including its editor and DSP state.
use super::instance::{CapturedPreset, ExternalParamInfo, ExternalPluginSpec, HostedExternalPlugin};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::process::{ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, atomic::{AtomicBool, AtomicU64, Ordering}};
use std::time::{Duration, Instant};

const BLOCK: usize = 4096;
const AUDIO: u8 = 1;
const CONTROL: u8 = 2;
const READY: u8 = 0xa6;
const AUDIO_REJECTED: u8 = 0xa7;
const MAX_MESSAGE: usize = 64 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
enum Control {
    Open(String, usize), Close, Parameters, FinishEditing, SetParameter(u32, f64), State, Restore(String),
    CapturePreset(bool), CheckedParameters,
}

fn write_json(w: &mut impl Write, value: &impl Serialize) -> io::Result<()> {
    write_frame(w, &serde_json::to_vec(value)?)
}

fn write_frame(w: &mut impl Write, data: &[u8]) -> io::Result<()> {
    if data.len() > MAX_MESSAGE { return Err(io::Error::other("Plug-in message too large")); }
    w.write_all(&(data.len() as u32).to_le_bytes())?;
    w.write_all(data)?;
    w.flush()
}

fn read_json<T: DeserializeOwned>(r: &mut impl Read) -> io::Result<T> {
    let mut size = [0; 4];
    r.read_exact(&mut size)?;
    let size = u32::from_le_bytes(size) as usize;
    if size > MAX_MESSAGE { return Err(io::Error::other("Invalid plug-in response size")); }
    let mut bytes = vec![0; size];
    r.read_exact(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

// Both processes run the same executable and use native IEEE-754 sample representation.
fn samples(s: &[f32]) -> &[u8] {
    unsafe { std::slice::from_raw_parts(s.as_ptr().cast(), std::mem::size_of_val(s)) }
}
fn samples_mut(s: &mut [f32]) -> &mut [u8] {
    unsafe { std::slice::from_raw_parts_mut(s.as_mut_ptr().cast(), std::mem::size_of_val(s)) }
}

pub(super) struct Worker {
    input: BufWriter<ChildStdin>,
    output: BufReader<ChildStdout>,
    deadline: Arc<AtomicU64>,
    stopped: Arc<AtomicBool>,
    clock: Instant,
    left: Box<[f32; BLOCK]>,
    right: Box<[f32; BLOCK]>,
    offline: bool,
}

impl Drop for Worker {
    fn drop(&mut self) { self.stopped.store(true, Ordering::Release); }
}

impl Worker {
    pub(super) fn start(spec: &ExternalPluginSpec, rate: f64, offline: bool) -> Result<Self, String> {
        let mut child = Command::new(std::env::current_exe().map_err(|e| e.to_string())?)
            .arg("--host-plugin").stdin(Stdio::piped()).stdout(Stdio::piped())
            .stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
        let input = BufWriter::new(child.stdin.take().unwrap());
        let output = BufReader::new(child.stdout.take().unwrap());
        let clock = Instant::now();
        let deadline = Arc::new(AtomicU64::new(0));
        let stopped = Arc::new(AtomicBool::new(false));
        let until = deadline.clone();
        let stop = stopped.clone();
        std::thread::spawn(move || {
            loop {
                let limit = until.load(Ordering::Acquire);
                if stop.load(Ordering::Acquire) || (limit != 0 && clock.elapsed().as_millis() as u64 >= limit) {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                if matches!(child.try_wait(), Ok(Some(_))) { break; }
                std::thread::sleep(Duration::from_millis(25));
            }
            stop.store(true, Ordering::Release);
        });
        let mut worker = Self { input, output, deadline, stopped, clock, left: Box::new([0.; BLOCK]), right: Box::new([0.; BLOCK]), offline };
        let init: Result<(), String> = worker.exchange(60000, |w| {
            write_json(&mut w.input, &(spec, rate, offline))?;
            read_json(&mut w.output)
        }).map_err(|e| format!("{} closed during loading ({e})", spec.name))?;
        init?;
        Ok(worker)
    }

    fn exchange<T>(&mut self, ms: u64, f: impl FnOnce(&mut Self) -> io::Result<T>) -> io::Result<T> {
        if self.stopped.load(Ordering::Acquire) { return Err(io::Error::other("Plug-in host stopped")); }
        self.deadline.store(self.clock.elapsed().as_millis() as u64 + ms, Ordering::Release);
        let result = f(self);
        if result.is_err() { self.stopped.store(true, Ordering::Release); }
        self.deadline.store(0, Ordering::Release);
        result
    }

    fn control<T: DeserializeOwned>(&mut self, request: Control) -> Result<T, String> {
        self.exchange(15000, |w| {
            w.input.write_all(&[CONTROL])?;
            write_json(&mut w.input, &request)?;
            read_json::<Result<T,String>>(&mut w.output)
        }).map_err(|_| "The plug-in host stopped responding. Remove and reinsert this effect to retry.".to_string())?
    }
    pub(super) fn open(&mut self, title: &str, owner: usize) -> Result<(), String> { self.control(Control::Open(title.into(), owner)) }
    pub(super) fn close(&mut self) { let _ = self.control::<()>(Control::Close); }
    pub(super) fn list_parameters(&mut self) -> Result<Vec<ExternalParamInfo>, String> {
        self.control(Control::Parameters)
    }
    pub(super) fn checked_parameters(&mut self, finish_editing: bool) -> Result<HashMap<u32, f64>, String> {
        self.control(if finish_editing { Control::FinishEditing } else { Control::CheckedParameters })
    }
    pub(super) fn capture_preset(&mut self, finish_editing: bool) -> Result<CapturedPreset, String> {
        self.control(Control::CapturePreset(finish_editing))
    }
    pub(super) fn set(&mut self, id: u32, value: f64) { let _ = self.control::<()>(Control::SetParameter(id, value)); }
    pub(super) fn checked_state(&mut self) -> Result<String, String> { self.control(Control::State) }
    pub(super) fn restore(&mut self, s: &str) -> bool { self.control(Control::Restore(s.into())).unwrap_or(false) }

    pub(super) fn process(&mut self, l: &mut [f32], r: &mut [f32], bpm: f64) -> bool {
        for (l, r) in l.chunks_mut(BLOCK).zip(r.chunks_mut(BLOCK)) {
            let n = l.len().min(r.len());
            let rendered = self.exchange(if self.offline { 15000 } else { 250 }, |w| {
                w.input.write_all(&[AUDIO])?;
                w.input.write_all(&(n as u32).to_le_bytes())?;
                w.input.write_all(&bpm.to_le_bytes())?;
                w.input.write_all(samples(&l[..n]))?;
                w.input.write_all(samples(&r[..n]))?;
                w.input.flush()?;
                let mut tag = [0];
                w.output.read_exact(&mut tag)?;
                if tag == [AUDIO_REJECTED] { return Ok(false); }
                if tag != [READY] { return Err(io::Error::other("Invalid audio response")); }
                w.output.read_exact(samples_mut(&mut w.left[..n]))?;
                w.output.read_exact(samples_mut(&mut w.right[..n]))?;
                Ok(true)
            }).unwrap_or(false);
            if !rendered { return false; }
            l[..n].copy_from_slice(&self.left[..n]);
            r[..n].copy_from_slice(&self.right[..n]);
        }
        true
    }
}

pub fn run() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = BufWriter::new(io::stdout().lock());
    let (spec, rate, offline): (ExternalPluginSpec, f64, bool) = read_json(&mut input)?;
    let plugin = match HostedExternalPlugin::instantiate_local(spec, rate, offline) {
        Ok(p) => Arc::new(p),
        Err(e) => return write_json(&mut output, &Result::<(),String>::Err(e)),
    };
    write_json(&mut output, &Result::<(),String>::Ok(()))?;
    let mut left = [0.; BLOCK];
    let mut right = [0.; BLOCK];
    loop {
        let mut tag = [0];
        if input.read(&mut tag)? == 0 { return Ok(()); }
        match tag[0] {
            AUDIO => {
                let mut size = [0; 4];
                let mut tempo = [0; 8];
                input.read_exact(&mut size)?;
                input.read_exact(&mut tempo)?;
                let n = u32::from_le_bytes(size) as usize;
                if n > BLOCK { return Err(io::Error::other("Invalid audio block")); }
                input.read_exact(samples_mut(&mut left[..n]))?;
                input.read_exact(samples_mut(&mut right[..n]))?;
                let rendered = plugin.process_audio_blocking(&mut left[..n], &mut right[..n], f64::from_le_bytes(tempo));
                if offline && !rendered {
                    // No samples follow this tag. Live sessions keep the dry
                    // block and retry pending edits on the next callback.
                    output.write_all(&[AUDIO_REJECTED])?;
                    output.flush()?;
                    continue;
                }
                output.write_all(&[READY])?;
                output.write_all(samples(&left[..n]))?;
                output.write_all(samples(&right[..n]))?;
                output.flush()?;
            }
            CONTROL => match read_json(&mut input)? {
                Control::Open(title, owner) => write_json(&mut output, &super::instance::open_local_editor("worker", &title, plugin.clone(), owner))?,
                Control::Close => { super::instance::close_local_editor("worker"); write_json(&mut output, &Result::<(),String>::Ok(()))?; }
                Control::Parameters => write_json(&mut output, &Result::<_, String>::Ok(plugin.list_parameters()))?,
                Control::CheckedParameters => write_json(&mut output, &plugin.checked_parameters(false))?,
                Control::FinishEditing => {
                    let controls = super::instance::finish_local_editor("worker")
                        .and_then(|()| plugin.checked_parameters(false));
                    write_json(&mut output, &controls)?;
                }
                Control::SetParameter(id, v) => { plugin.set_parameter(id, v); write_json(&mut output, &Result::<(),String>::Ok(()))?; }
                // Preserve the original best-effort request used by existing
                // previews. Project writes use the strict operation below.
                Control::State => write_json(&mut output, &Result::<_, String>::Ok(plugin.get_state_chunk_b64()))?,
                Control::CapturePreset(finish_editing) => {
                    let ready = if finish_editing {
                        super::instance::finish_local_editor("worker")
                    } else { Ok(()) };
                    let preset = ready.and_then(|()| plugin.capture_preset(false));
                    // Bound the complete reply, not just the opaque state.
                    // Decline oversized presets without killing a healthy worker.
                    if !matches!(&preset, Ok((state, _)) if state.len() > MAX_MESSAGE) {
                        let bytes = serde_json::to_vec(&preset)?;
                        if bytes.len() <= MAX_MESSAGE {
                            write_frame(&mut output, &bytes)?;
                            continue;
                        }
                    }
                    let error = Result::<CapturedPreset, String>::Err("Plug-in preset is too large".into());
                    write_json(&mut output, &error)?;
                }
                Control::Restore(s) => write_json(&mut output, &Result::<_,String>::Ok(plugin.set_state_chunk_b64(&s)))?,
            },
            _ => return Err(io::Error::other("Invalid plug-in command")),
        }
    }
}
