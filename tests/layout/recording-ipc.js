// Desktop event and recording boundary for the bundled-renderer smoke test.
// Tests supply MIDI packets and control when the WAV finishes; no real device or files.
// Keep the previous demo session for layout checks. The live app opens an empty studio.
try { localStorage.setItem('monolith.layoutDemo', '1'); } catch {}
(() => {
  const callbacks = new Map();
  const listeners = new Map();
  let seq = 0;
  const source = 'Studio/Projects/Untitled Session.mono';
  let take = 0;
  let audio;
  const mock = window.mockRecorder = {
    graphs: 0, saves: [], projects: [], trashed: [], moves: [], templates: [], recoveries: [], destroyed: 0, virtual: [], reads: [],
    async close() {
      const event = 'tauri://close-requested';
      const id = listeners.get(event);
      await callbacks.get(id)({ event, id, payload: null });
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback(fn) { const id = ++seq; callbacks.set(id, fn); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(cmd, args = {}) {
      switch (cmd) {
        case 'plugin:event|listen': listeners.set(args.event, args.handler); return args.handler;
        case 'plugin:window|destroy': mock.destroyed++; return;
        case 'workspace_status': return {
          needs_setup: !!mock.skipSetup, projects_root: mock.skipSetup ? null : 'Studio', suggested_default: 'Studio', projects: mock.projects, templates: mock.templates.map(t => t.summary),
          last_opened_bundle: mock.lastOpened ?? null, custom_plugin_paths: [], bounces_dir: null, library_dir: null,
        };
        case 'get_audio_inventory': return {
          output_devices: ['Out'], input_devices: ['Mic'], active_output: 'Out', selected_output: 'Out',
          active_input: 'Mic', sample_rate: 48000, buffer_size: 256, stream_active: true,
        };
        case 'get_midi_inputs': return [];
        case 'start_telemetry_stream': {
          let index = 0;
          mock.frame = (peak, playing = true, beat = 0) => {
            const bytes = new ArrayBuffer(1248), view = new DataView(bytes);
            view.setUint32(0, 0x544c4e4d, true);
            view.setUint32(4, 2, true);
            view.setFloat64(8, beat, true);
            mock.playhead = beat;
            view.setUint32(24, playing ? 1 : 0, true);
            view.setFloat32(32, -1.72, true); // sample peak, NOT true peak
            view.setFloat32(64, -Infinity, true);
            view.setFloat32(72, peak, true);
            callbacks.get(args.onFrame.id)({ index: index++, message: bytes });
          };
          return;
        }
        case 'start_midi_monitor_stream': {
          let index = 0;
          mock.midi = (message, key = mock.midiRoute?.active_track_key) => callbacks.get(args.onEvent.id)({
            index: index++, message: { ...message, target_track_key: key },
          });
          return;
        }
        case 'set_midi_routing': mock.midiRoute = args.config; return;
        case 'send_virtual_midi': mock.virtual.push(args.bytes); return;
        case 'sync_daw_session': mock.graphs++; mock.session = args.payload; return;
        case 'get_update_settings': return { auto_check_updates: false, never_ask_updates: true, ignored_update_versions: [] };
        case 'scan_plugins': return [[], []];
        case 'get_yt_tool_status': return { yt_dlp_found: false, ffmpeg_found: false, bin_dir: '' };
        case 'confirm_project_action':
          mock.switchPrompts = (mock.switchPrompts ?? 0) + 1;
          if (mock.holdChoice) await new Promise(resolve => { mock.finishChoice = resolve; });
          return !!mock.allowProjectSwitch;
        case 'launch_project_path': return mock.launchFile ?? null;
        case 'dialog_project_file': return mock.openFile ?? null;
        case 'dialog_pick_mono_bundle': return mock.openFolder ?? null;
        case 'workspace_has_project_markers': return args.path === mock.markedProject;
        case 'fl_files':
          mock.flLookups = (mock.flLookups ?? 0) + 1;
          return mock.flCandidates ?? [];
        case 'list_logic_projects':
          mock.logicLookups = (mock.logicLookups ?? 0) + 1;
          if (!mock.logicCandidates?.length) throw new Error('No Logic projects found.');
          return mock.logicCandidates;
        case 'read_logic_project':
          mock.logicReader = args.path;
          throw new Error('Stopped at Logic reader.');
        case 'show_logic_import_error': return;
        case 'read_fl_project':
          mock.flReader = args.path;
          throw new Error('Stopped at FL Studio reader.');
        case 'load_project_bundle':
          mock.folderLoads = (mock.folderLoads ?? 0) + 1;
          if (!args.deferActivation) throw new Error('Projects must not update Recents before acceptance.');
          if (mock.documents?.[args.bundleDir]) return structuredClone(mock.documents[args.bundleDir]);
          const template = mock.templates.find(t => t.summary.bundle_dir === args.bundleDir);
          if (template) return { bundle_dir: args.bundleDir, project_json: JSON.stringify(template.manifest), manifest_revision: 'd'.repeat(64) };
          if (mock.documents) throw new Error('Open the original .mono folder or its .monolith file.');
          if (args.bundleDir !== mock.openFolder) throw new Error('Unexpected open.');
          return { bundle_dir: args.bundleDir, project_json: JSON.stringify(mock.templates[0].manifest), manifest_revision: 'e'.repeat(64) };
        case 'workspace_record_opened_bundle':
          if (!args.expectedRevision) throw new Error('Missing document receipt');
          mock.activeRevision = args.expectedRevision;
          mock.lastOpened = args.bundleDir;
          return;
        case 'workspace_create_project': {
          if (!args.templateBundleDir) {
            mock.scratchDeferred = args.deferActivation;
            return { bundle_dir: source, project_json: '{}', manifest_revision: 'a'.repeat(64) };
          }
          if (!args.deferActivation || args.expectedTemplateRevision !== 'd'.repeat(64)) {
            throw new Error('Template must match the preflight receipt and wait for activation.');
          }
          mock.templateWrites = (mock.templateWrites ?? 0) + 1;
          const item = mock.templates.find(t => t.summary.bundle_dir === args.templateBundleDir);
          if (!item) throw new Error('Missing template');
          if (mock.holdCreate) await new Promise(resolve => { mock.finishCreate = resolve; });
          const project = structuredClone(item.manifest);
          project.session.title = args.projectName + ' 2';
          project.session.playheadBeat = 0;
          return { bundle_dir: 'Studio/Projects/' + project.session.title + '.mono', project_json: JSON.stringify(project), manifest_revision: 'b'.repeat(64) };
        }
        case 'workspace_record_created_project':
          if (args.bundleDir === source) mock.scratchAccepted = args.bundleDir;
          else {
            mock.accepted = args.bundleDir;
            mock.projects = ['Pair 2', 'Old mix'].map((title, index) => ({
              ...mock.templates[0].summary, is_template: false, name: title + '.mono', title,
              bundle_dir: 'Studio/Projects/' + title + '.mono', manifest_revision: (index ? 'a' : 'b').repeat(64),
            }));
          }
          return;
        case 'workspace_list_trash': return structuredClone(mock.trashed);
        case 'workspace_move_bundle': {
          const original = 'Studio/Projects/Old mix.mono';
          const archived = 'Studio/.monolith-trash-v1/Projects/' + 'a'.repeat(32) + '/Old mix.mono';
          if (args.bundleDir !== (args.restore ? archived : original) || args.activeBundleDir !== mock.accepted ||
              args.expectedRevision !== 'a'.repeat(64)) throw new Error('Wrong project or unconfirmed move.');
          if (args.restore && mock.restoreConflict) throw new Error('Old mix.mono already exists. The copy in Trash is unchanged.');
          const incoming = args.restore ? mock.trashed : mock.projects;
          const outgoing = args.restore ? mock.projects : mock.trashed;
          const at = incoming.findIndex(row => row.bundle_dir === args.bundleDir);
          if (at < 0) throw new Error('Missing library item.');
          const [row] = incoming.splice(at, 1);
          const destination = args.restore ? original : archived;
          outgoing.push({ ...row, bundle_dir: destination, trashed_at: new Date().toISOString() });
          mock.moves.push(args.restore ? 'restore' : 'trash');
          return destination;
        }
        case 'load_recovery_session': return structuredClone(mock.restartBackup ?? null);
        case 'clear_recovery_session':
          if (!mock.restartBackup || args.expectedRevision !== mock.restartBackup.revision) {
            throw new Error('Cannot remove an unrelated restart backup.');
          }
          mock.cleared = true;
          mock.restartBackup = null;
          return true;
        case 'dialog_pick_audio_file': return mock.referenceFile ?? null;
        case 'analyze_reference_audio': {
          if (mock.failReference) throw new Error('Reference unavailable.');
          await new Promise(resolve => { mock.finishReference = resolve; });
          return { name: mock.referenceFile, wav_relative_path: 'audio/ref.wav', integrated_lufs: -12 };
        }
        case 'set_reference_ab':
          if (mock.rejectReferenceSwitch) throw 'Reference file unavailable.';
          mock.referenceAB = args;
          return;
        case 'dialog_pick_audio_files': return mock.files ?? [];
        case 'import_local_audio': {
          const title = args.sourcePath;
          if (title === 'Double.wav') await new Promise(resolve => { mock.finishFile = resolve; });
          return {
            title, wav_relative_path: 'audio/' + title, peak_relative_path: 'peaks/' + title + '.peak',
            duration_seconds: 2, detected_bpm: 120, peaks: [0.1, 0.5, 0.7, 0.2], transients: [0.25, 0.75],
          };
        }
        case 'get_region_waveform': {
          mock.reads.push(args);
          const peak = args.wavPath === 'audio/rec01.wav' ? 0.3 : 0.6;
          return {
            minPeaks: Array(args.buckets).fill(-peak), maxPeaks: Array(args.buckets).fill(peak),
            rmsPeaks: Array(args.buckets).fill(peak / 2), sampleRate: 48000,
            durationSeconds: args.durationBeats * 60 / args.sessionBpm,
          };
        }
        case 'transport_command':
          if (args.action === 'seek') mock.playhead = args.value;
          return;
        case 'start_recording_take':
          mock.startTake = args;
          mock.finish = null;
          audio = 'audio/rec' + String(++take).padStart(2, '0') + '.wav';
          return audio;
        case 'stop_recording_take': return new Promise((resolve, reject) => {
          mock.finish = success => {
            if (!success) return reject('Disk full');
            resolve({
              wav_relative_path: audio, peak_relative_path: audio.replace('audio/', 'peaks/').replace('.wav', '.peak'),
              capture_start_beat: mock.captureStartBeat ?? mock.playhead ?? 0,
              duration_seconds: mock.beats ? mock.beats * 60 / mock.session.bpm : 4,
              peaks: Array.from({ length: 32 }, (_, i) => (i % 4 + take) / 10), transients: [0.5],
            });
          };
        });
        case 'workspace_save_as_template': {
          if (mock.activeRevision && args.expectedRevision !== mock.activeRevision) throw new Error('Stale template source');
          if (mock.templates.some(t => t.summary.title === args.templateName)) {
            throw new Error('Template already exists. Choose a different template name.');
          }
          const manifest = JSON.parse(args.projectJson);
          const summary = {
            name: args.templateName + '.mono', title: args.templateName, is_template: true,
            bundle_dir: 'Studio/Templates/' + args.templateName + '.mono',
            track_count: manifest.tracks.length, region_count: manifest.regions.length,
            saved_at: manifest.savedAt, bpm: manifest.session.bpm, sample_rate: 48000,
            key_root: 'C', key_scale: 'Minor',
          };
          mock.templates.push({ manifest, summary, source: args.sourceBundleDir });
          return summary;
        }
        case 'workspace_save_project_as':
          if (args.overwrite) throw new Error('Overwrite requests are not supported.');
          if (args.projectName === 'Existing') throw new Error('A project named "Existing.mono" already exists in this folder.');
          mock.saves.push({ requestedRemoval: 'consumeScratch' in args, manifest: JSON.parse(args.projectJson) });
          mock.activeRevision = 'c'.repeat(64);
          return { bundle_dir: 'Studio/Projects/Chorus.mono', project_json: args.projectJson, manifest_revision: mock.activeRevision };
        case 'save_project_bundle':
          if (mock.activeRevision && args.expectedRevision !== mock.activeRevision) throw new Error('Stale project revision');
          if (mock.folderMoved) {
            throw new Error('The original project folder moved or was replaced. Restore it and retry, or check Projects > Recovery for a copy.');
          }
          if (mock.holdWrite) {
            mock.holdWrite = false;
            await new Promise(resolve => { mock.releaseWrite = resolve; });
          }
          if (mock.failWrite) {
            mock.failWrite = false;
            throw new Error('Disk full');
          }
          mock.saves.push({ manifest: JSON.parse(args.projectJson) });
          mock.activeRevision = mock.saves.length.toString(16).padStart(64, '0');
          return { project_file: args.bundleDir, manifest_revision: mock.activeRevision };
        case 'save_edit_recovery': {
          if (mock.activeRevision && args.expectedRevision !== mock.activeRevision) throw new Error('Stale recovery source');
          const manifest = JSON.parse(args.projectJson);
          const summary = {
            id: String(mock.recoveries.length), title: manifest.session.title, savedAt: manifest.savedAt,
            tracks: manifest.tracks.length, regions: manifest.regions.length, bytes: args.projectJson.length,
          };
          mock.recoveries.push({ manifest, summary });
          return summary;
        }
        case 'list_edit_recoveries': return mock.recoveries.map(copy => copy.summary);
        case 'remove_edit_recovery':
          mock.recoveries = mock.recoveries.filter(copy => copy.summary.id !== args.id);
          return;
        case 'workspace_open_explorer': mock.openedFolder = args.path; return;
        default: return null;
      }
    },
  };
})();
