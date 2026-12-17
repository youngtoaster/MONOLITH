import test from 'node:test';
import assert from 'node:assert/strict';
import { useDawStore } from '../store/useDawStore';
import { engineBridge } from './tauriBridge';
import type { MonoProjectBundle, PluginInstance, WorkspaceStatus } from '../types/daw';

const active = 'Studio/Projects/Prior.mono';
const imported = 'Studio/Projects/FL Session.mono';
const state = useDawStore.getState;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const gain: PluginInstance = {
  id: 'gain-fixture', kind: 'external', name: 'Test Gain', vendor: 'Fixture', externalFormat: 'CLAP',
  externalUid: 'fixture', externalPath: 'gain.clap', stateChunkB64: 'c2F2ZWQ=', params: {},
  mode: 'Stereo', bypass: false, sidechainSourceId: null,
};
const open = () => state().openProjectPath('Pack/Fixture.flp', 'fl');
const event = (id: number, body: Buffer) => Buffer.concat([Buffer.from([id, body.length]), body]);
function fixture(midiOnly = false) {
  const item = Buffer.alloc(32);
  item.writeUInt16LE(20480, 4);
  item.writeUInt16LE(midiOnly ? 20481 : 1, 6);
  item.writeUInt32LE(192, 8);
  item.writeUInt16LE(499,12);
  const note = Buffer.alloc(24);
  note.writeUInt16LE(1,6); note.writeUInt32LE(48,8); note.writeUInt16LE(60,12); note[21]=100;
  const contents = Buffer.concat([
    event(199,Buffer.from('20.8.4')), event(194,Buffer.from('FL Session','utf16le')),
    Buffer.from([64,1,0]), event(196,Buffer.from('Samples/Lead.wav','utf16le')),
    ...(midiOnly ? [Buffer.from([65,1,0]), event(224,note)] : []),
    Buffer.from([99,0,0]), event(233,item),
  ]);
  const header = Buffer.alloc(22);
  header.write('FLhd'); header.writeUInt32LE(6,4); header.writeUInt16LE(2,10); header.writeUInt16LE(96,12);
  header.write('FLdt',14); header.writeUInt32LE(contents.length,18);
  return Uint8Array.from(Buffer.concat([header,contents])).buffer;
}

function desktop(t: test.TestContext, options: { hold?: string; holdAfter?: number; cancel?: boolean; setup?: boolean; midi?: boolean; missing?: boolean; cold?: boolean; warning?: boolean; plugin?: boolean } = {}) {
  const workspace: WorkspaceStatus = {
    needs_setup: !!options.setup, projects_root: options.setup ? null : 'Studio',
    suggested_default: 'Studio', bounces_dir: null, library_dir: null,
    last_opened_bundle: active, projects: [], templates: [], custom_plugin_paths: [],
  };
  useDawStore.setState({ ...useDawStore.getInitialState(), workspace, currentBundleDir: options.cold ? null : active,
    currentDocumentRevision: options.cold ? null : 'original', restartRevision: options.cold ? null : 'pending-restart', externalPlugins: [],
    notebook: { lyrics: options.cold ? undefined : 'Prior lyric', sections: [], mixes: [] },
  }, true);
  engineBridge.beginPluginSession();
  if (options.plugin) {
    useDawStore.setState({tracks:state().tracks.map((track,i) => i ? track : {...track,inserts:[gain]})});
  }
  engineBridge.bindStateProvider(() => ({...state(), bundleDir:state().currentBundleDir, playheadBeats:0}));
  if (options.warning) useDawStore.setState({refreshPluginEdits: async () => 'A native plug-in was not verified.'});
  const prompts: Array<{title?: string; message?: string}> = [];
  const editor = {value:0.75, unverified:false};
  let diskSave: MonoProjectBundle | undefined;
  let heldCalls = 0;
  const calls: string[] = [];
  const lastOpened = () => workspace.last_opened_bundle;
  const skeleton = state().exportMonoBundleJson('FL Session (FL import)');
  skeleton.regions = []; skeleton.session.notebook = {sections:[],mixes:[]};
  let published: MonoProjectBundle | undefined;
  let fail: string | undefined;
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  Object.defineProperty(globalThis, 'window', { configurable:true, value:{__TAURI_INTERNALS__:{
    async invoke(cmd: string, args: { path?: string; media?: boolean; bundleDir?: string; title?: string; message?: string; deferActivation?: boolean;
      token?: string; sources?: string[]; projectsRoot?: string; projectJson?: string; expectedRevision?: string;
      manifestRevision?: string; mediaRevision?: string; finishEditing?: boolean }) {
      calls.push(cmd);
      if (cmd === options.hold && heldCalls++ === (options.holdAfter ?? 0)) { entered(); await wait; }
      if (cmd === fail) throw new Error('Import fixture failed: '+cmd);
      switch(cmd) {
        case 'fl_files': return args.media ? (options.missing ? [] : ['Pack/Samples/Lead.wav']) : [args.path];
        case 'read_fl_project': return fixture(options.midi);
        case 'confirm_project_action':
          prompts.push(args);
          return !options.cancel && args.title !== 'Locate FL samples';
        case 'stage_fl_import':
          assert.equal(args.projectsRoot,'Studio');
          assert.deepEqual(args.sources,options.midi || options.missing ? [] : ['Pack/Samples/Lead.wav']);
          return {token:'private',project_json:JSON.stringify(skeleton),assets:options.midi || options.missing ? {} : {
            'Pack/Samples/Lead.wav':{wav_relative_path:'audio/Lead.wav',peak_relative_path:'peaks/Lead.peak',duration_seconds:3,peaks:[.4],transients:[]},
          }};
        case 'publish_project_import':
          assert.equal(args.token,'private');
          assert.equal(lastOpened(),active);
          published=JSON.parse(args.projectJson!);
          return {bundle_dir:imported,project_json:args.projectJson,manifest_revision:'complete',media_revision:'known-audio'};
        case 'verify_published_project_import':
          assert.equal(args.bundleDir,imported); assert.equal(args.manifestRevision,'complete');
          assert.equal(args.mediaRevision,'known-audio'); assert.equal(state().currentBundleDir,options.cold ? null : active);
          assert.equal(lastOpened(),active); return;
        case 'discard_project_import': assert.equal(args.token,'private'); return;
        case 'workspace_record_opened_bundle':
          assert.equal(args.bundleDir,imported); assert.equal(args.expectedRevision,'complete');
          assert.equal(state().currentBundleDir,imported);
          workspace.last_opened_bundle=imported;
          return;
        case 'workspace_initialize':
          Object.assign(workspace,{needs_setup:false,projects_root:'Studio'});
          return workspace;
        case 'workspace_status':return workspace;
        case 'load_project_bundle':
          assert.equal(args.bundleDir,imported); assert.equal(args.deferActivation,true); assert.ok(published);
          return {bundle_dir:imported,project_json:JSON.stringify(published),manifest_revision:'complete'};
        case 'open_external_plugin_editor': return;
        case 'get_external_plugin_params':
          if (editor.unverified) throw new Error('Worker did not respond');
          return {editor_closed:args.finishEditing, parameters:[{id:7,read_only:false,value_normalized:editor.value}]};
        case 'save_project_bundle':
          assert.equal(args.bundleDir,active); assert.equal(args.expectedRevision,'original');
          diskSave=JSON.parse(args.projectJson!);
          return {bundle_dir:active,project_json:args.projectJson,manifest_revision:'saved-lyric'};
        case 'workspace_create_project': case 'clear_recovery_session':
          throw new Error('Forbidden import lifecycle call: '+cmd);
      }
    },
  }}});
  t.after(() => { release(); state().clearToast(); engineBridge.beginPluginSession(); Reflect.deleteProperty(globalThis, 'window'); });
  return {calls, prompts, editor, started, release, doc:() => published, saved:() => diskSave, lastOpened,
    setFailure:(cmd?:string)=>{ fail=cmd; }};
}

test('a late edit aborts the private FL stage and does not switch the song or clear Undo', async t => {
  const proof = desktop(t,{hold:'stage_fl_import'});
  const pending = open();
  await proof.started;
  await assert.rejects(open(),/already running/);
  state().setLyrics('Only in the active song');
  useDawStore.setState({hasUnsavedChanges:true});
  proof.release();
  await assert.rejects(pending,/latest edits stayed open/);
  assert.equal(state().currentBundleDir,active);
  assert.equal(state().notebook.lyrics,'Only in the active song');
  assert.ok(state().undoLabel);
  assert.equal(state().restartRevision,'pending-restart');
  assert.equal(proof.lastOpened(),active);
  assert.deepEqual(proof.calls.filter(c=>c.includes('import')),['stage_fl_import','discard_project_import']);
});

test('closing the destination setup cancels the pending FL import; configuring Projects later does not restart it', async t => {
  const proof = desktop(t,{setup:true});
  await open();
  assert.equal(state().pendingImport?.format,'fl');
  state().setWorkspaceModalOpen(false);
  assert.equal(state().pendingImport,null);
  await state().initializeProjectsFolder('Studio',false);
  assert.equal(state().currentBundleDir,active);
  assert.deepEqual(proof.calls,['workspace_initialize']);
});

test('canceling the FL review never stages or publishes a project', async t => {
  const proof = desktop(t,{cancel:true});
  await open();
  assert.equal(proof.lastOpened(),active);
  assert.ok(!proof.calls.includes('stage_fl_import'));
});

test('failed FL staging/publish keep Recents; a pristine scratch retry auto-opens the checked manifest', async t => {
  const proof = desktop(t,{cold:true});
  for (const command of ['stage_fl_import','publish_project_import']) {
    proof.setFailure(command);
    await assert.rejects(open(),/Import fixture failed/);
    assert.equal(state().currentBundleDir,null);
    assert.equal(proof.lastOpened(),active);
  }
  assert.equal(proof.calls.filter(c=>c==='discard_project_import').length,1);
  proof.setFailure();
  await open();
  const doc = proof.doc()!;
  assert.equal(doc.regions.length,1);
  assert.equal(doc.regions[0].wavPath,'audio/Lead.wav');
  assert.equal(state().currentDocumentRevision,'complete');
  assert.equal(state().currentBundleDir,imported);
  assert.equal(proof.lastOpened(),imported);
  assert.ok(proof.calls.indexOf('verify_published_project_import') > proof.calls.lastIndexOf('publish_project_import'));
  assert.ok(proof.calls.indexOf('workspace_record_opened_bundle') > proof.calls.indexOf('verify_published_project_import'));
  assert.ok(!proof.calls.includes('clear_recovery_session'));
});

test('a newer edit during FL publication leaves the complete copy separate without advancing Recents', async t => {
  const proof = desktop(t,{hold:'publish_project_import'});
  const pending = open();
  await proof.started;
  state().setLyrics('Keep the session open');
  proof.release();
  await pending;
  assert.equal(proof.doc()?.regions.length,1);
  assert.equal(state().currentBundleDir,active);
  assert.equal(state().notebook.lyrics,'Keep the session open');
  assert.equal(proof.lastOpened(),active);
  assert.match(state().toastMessage ?? '', /saved as a separate project/);
  assert.ok(!proof.calls.includes('discard_project_import'));
});

for (const content of ['midi', 'missing'] as const) {
  test(`FL ${content} still publishes without managed audio`, async t => {
    const proof=desktop(t,{[content]:true,cold:true});
    await open();
    const doc=proof.doc()!;
    assert.deepEqual(doc.directories,{audio:[],peaks:[]});
    assert.equal(doc.regions[0].kind,content==='midi'?'midi':'audio');
    if(content==='midi') assert.equal(doc.regions[0].midiNotes?.[0].pitch,60);
    else assert.ok(doc.regions[0].muted);
    assert.equal(proof.lastOpened(),imported);
  });
}


test('a moved published destination preserves dirty FL lyrics, Undo, and Recents', async t => {
  const proof = desktop(t);
  proof.setFailure('verify_published_project_import');
  state().setLyrics('Current verse, never saved');
  useDawStore.setState({hasUnsavedChanges:true});
  await assert.rejects(open(),/Your current session stayed open/);
  assert.equal(state().currentBundleDir,active);
  assert.equal(state().notebook.lyrics,'Current verse, never saved');
  assert.ok(state().undoLabel);
  assert.equal(state().restartRevision,'pending-restart');
  assert.equal(proof.lastOpened(),active);
  assert.ok(!proof.calls.some(c=>['sync_daw_session','workspace_record_opened_bundle','discard_project_import'].includes(c)));
});

test('an edit during the final FL verification leaves the completed copy separate', async t => {
  const proof = desktop(t,{hold:'verify_published_project_import'});
  const pending = open();
  await proof.started;
  assert.equal(proof.doc()?.regions.length,1);
  state().setLyrics('Edit while checking already-published audio');
  proof.release();
  await pending;
  assert.equal(state().notebook.lyrics,'Edit while checking already-published audio');
  assert.equal(state().currentBundleDir,active);
  assert.equal(proof.lastOpened(),active);
  assert.ok(!proof.calls.includes('workspace_record_opened_bundle'));
  assert.match(state().toastMessage ?? '',/saved as a separate project/);
});


test('saved import keeps exactly the dirty lyrics and Undo/Redo until the artist saves', async t => {
  const proof = desktop(t);
  state().setLyrics('Old editable verse');
  state().setProjectTitle('Title with its own undo step');
  state().undo();
  assert.ok(state().canUndo && state().canRedo);
  useDawStore.setState({hasUnsavedChanges:true});
  const history=state().commandHistory;
  await tick();
  const syncs=proof.calls.filter(c=>c==='sync_daw_session').length;
  await open();
  assert.equal(state().notebook.lyrics,'Old editable verse');
  assert.equal(state().commandHistory,history);
  assert.equal(state().currentBundleDir,active);
  assert.equal(proof.lastOpened(),active);
  assert.equal(proof.calls.filter(c=>c==='sync_daw_session').length,syncs);
  assert.ok(!proof.calls.includes('workspace_record_opened_bundle'));
  assert.match(proof.prompts.find(p=>p.title==='Import a separate project')?.message ?? '',/stay open with its edits and history/);
  const action=state().toastAction!;
  assert.equal(action.label,'Open imported project');
  const verifyCount = proof.calls.filter(c=>c==='verify_published_project_import').length;
  action.run();
  await tick();
  assert.ok(!proof.prompts.some(p=>p.title==='Open project'));
  assert.equal(proof.calls.filter(c=>c==='verify_published_project_import').length,verifyCount);
  assert.equal(state().notebook.lyrics,'Old editable verse');
  assert.equal(state().commandHistory,history);
  assert.equal(state().currentBundleDir,active);
  assert.equal(proof.lastOpened(),active);
  assert.match(state().toastMessage ?? '',/Save your current project.*try again from Projects/);

  useDawStore.setState({projectNamedByUser:true,restartRevision:null});
  assert.ok(await state().saveCurrentProject());
  assert.equal(proof.saved()?.session.notebook?.lyrics,'Old editable verse');
  assert.equal(state().hasUnsavedChanges,false);
  assert.equal(proof.lastOpened(),active);
  // Use the same receipt-bound entry point after saving.
  action.run();
  await tick();
  assert.equal(state().currentBundleDir,imported);
  assert.equal(proof.lastOpened(),imported);
  assert.ok(!proof.prompts.some(p=>p.title==='Open project'));
});

test('a new lyric while opening a previously clean import leaves the source current', async t => {
  const proof = desktop(t,{hold:'verify_published_project_import',holdAfter:1});
  await open();
  state().toastAction!.run();
  await proof.started;
  state().setLyrics('Unsaved draft during destination verification');
  useDawStore.setState({hasUnsavedChanges:true});
  proof.release();
  await tick();
  assert.equal(state().currentBundleDir,active);
  assert.equal(state().notebook.lyrics,'Unsaved draft during destination verification');
  assert.ok(state().canUndo);
  assert.equal(proof.lastOpened(),active);
  assert.ok(!proof.prompts.some(p=>p.title==='Open project'));
});

for (const status of ['edited','unverified'] as const) {
  test(`a ${status} vendor editor opened during explicit import verification cannot be discarded`, async t => {
    const proof = desktop(t,{hold:'verify_published_project_import',holdAfter:1,plugin:true});
    await open();
    assert.equal(state().hasUnsavedChanges,false);
    state().toastAction!.run();
    await proof.started;
    await engineBridge.openExternalPluginEditor(gain.id,gain);
    if (status==='edited') proof.editor.value = 0.25;
    else proof.editor.unverified = true;
    proof.release();
    await tick();
    assert.equal(state().currentBundleDir,active);
    assert.equal(state().tracks[0].inserts[0],gain);
    assert.equal(state().hasUnsavedChanges,status==='edited');
    assert.equal(proof.lastOpened(),active);
    assert.ok(!proof.prompts.some(p=>p.title==='Open project'));
    assert.match(state().toastMessage ?? '',status==='unverified'
      ? /did not return its settings.*Save your current project/ : /Save your current project/);
    assert.equal(proof.calls.filter(c=>c==='get_external_plugin_params').length,2);
  });
}

test('a clean named session still stays open until explicit Open', async t => {
  const proof = desktop(t);
  await open();
  assert.equal(state().currentBundleDir,active);
  assert.equal(proof.lastOpened(),active);
  assert.ok(state().toastAction);
});

test('uncertain native edits prevent automatic activation even in otherwise empty scratch', async t => {
  const proof = desktop(t,{cold:true,warning:true});
  await open();
  assert.equal(state().currentBundleDir,null);
  assert.equal(proof.lastOpened(),active);
  assert.ok(state().toastAction);
  const prompt=proof.prompts.find(p=>p.title==='Import a separate project');
  assert.match(prompt?.message ?? '',/not verified/);
  assert.match(prompt?.message ?? '',/separate copy/);
});
