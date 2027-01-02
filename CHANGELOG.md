# Changelog

## 3.6.1

- Overhauled the Studio Settings modal, File dropdown menus, Updates page, Save Project / Export / Plugin dialogs, and Projects Hub / Workspace Setup screens with unified theme-aware surfaces across Dark Mode, Light Mode, and all 7 Studio Themes.
- Replaced legacy checkboxes in Settings (`Audio`, `MIDI`, `Appearance`, `AI Mixing`, `Collaboration`, and `Setup`) with clean tactile pill switches, widened sidebar navigation with an active indicator rail, added framed dual-swatch theme cards with active badges, and standardized nested card/input/button radii and spacing.

## 3.6.0

- Added optional **Mixing with AI** toggle and provider linking under **Studio Settings → AI Mixing**, supporting **OpenAI**, **Anthropic Claude**, **Google Gemini**, **Ollama / LM Studio**, **Custom OpenAI-Compatible** endpoints, and a deterministic offline **Monolith Built-In Mix Engineer** (`apiKey` stored strictly in local machine storage and excluded from `.mono` project files).
- Added a dedicated **AI Mix** bottom console tab (with Top Control Bar and Track Inspector entry points when enabled) where you can describe the vocal or track mix you want via natural language or quick direction presets, generate DSP insert/level/EQ/compression/reverb plans, and iteratively refine across revisions (`Rev 1..N`).
- Added automatic preservation of your pre-AI mix and untouched **"(Original)" muted backup track**, live **A · Original / B · AI Mix** instant compare switching during playback, direct backup-track auditioning (`Audition Backup Track`), clickable active insert chains, and one-click **Revert to Original** or **Keep AI Mix**.

## 3.5.1

- Added cross-track plug-in **Move** (plain drag) and **Copy with all settings** (**Shift + Drag**) across the Mixer, Track Inspector, Master Bus Chain, and Timeline Track Headers, with live `MOVE` / `COPY` destination highlighting and full Undo/Redo support.
- Extended the same **Drag = Move, Shift + Drag = Copy** workflow across the entire studio:
  - **Aux Sends** across Mixer Channel Strips, Track Inspector, and Timeline Track Headers (`transferSend`).
  - **Audio & MIDI Clips** on the Arrange Timeline (`Shift + Drag` creates a duplicate clip at any valid destination lane/beat, while `Shift + Click` continues toggling multi-selection).
  - **Track Headers** (`Shift + Drag` duplicates a track with all clips, plug-ins, and mix settings).
  - **KeyMatrix MIDI Notes** (`Shift + Drag` copies selected notes to a new beat/pitch while leaving originals intact).

## 3.5.0

- Overhauled the plug-in picker across Track Inspector, Mixer Strips, Master Bus Chain, and the full Plug-in Library modal with a unified searchable browser featuring category filter pills and a persistent **Recently used (Last 6)** section (covering both Monolith DSP and scanned 3rd-party VST3/CLAP plug-ins) followed by **All plug-ins**.
- Upgraded insert workflow ergonomics: added one-click **Duplicate Insert**, **Move Up / Down** slot controls, **Reset to Factory Defaults**, **Save 3rd-Party State Snapshot**, and track **Copy / Paste FX Chain** actions across Inspector, Mixer, and Master Bus.
- Upgraded floating hardware plug-in windows with an **A / B Compare** switcher + **Copy A/B**, chain slot stepper (`‹ Slot X/Y ›`), inline **Duplicate / Reorder / Remove** actions, expanded factory presets, and live **Gain Reduction (`GR`)** telemetry metering alongside `L/R` output peaks.

## 3.4.3

- Removed the 64-beat automation ceiling so volume automation scales cleanly across the entire arrangement, added live **Touch / Latch** fader automation recording during playback, and added a **Reset** control in the track automation header.
- Added non-destructive **Reverse Audio** (`Shift+R` / Waveform Editor & clip menu) and one-click peak **Normalize (-1.0 dBFS)** (`Shift+N` / Waveform Editor & clip menu) with mirrored waveform display and matching Rust live playback and offline mix export.
- Added a direct **+ Stock FX…** insert selector and per-slot **Remove** controls inside the **Master Bus Chain** (`MasterRackView`).
- Added a real-time **Metronome Click Level** (`0–150%`) slider beside `Click` wired directly to the Rust audio engine, plus **Pre-roll Count-In** support when starting MIDI recording on desktop.
- Added global DAW shortcuts for selected track **Mute (`M`)**, **Solo (`S`)**, bar-by-bar **Step Back/Forward (`,` / `.`)**, and **Duplicate Clip (`Ctrl/Cmd+D`)**.

## 3.4.2

- Made cross-track clip drag-and-drop hit full track rows cleanly (even over expanded automation lanes or row borders), added live destination lane highlighting, and surfaced a clear notice when dropping onto an incompatible track kind.
- Improved track header vertical drag reordering with row-geometry fallback and active-drag row visual feedback, plus added a direct Duplicate button in every track header (opening both **Duplicate track with clips** and **Duplicate settings & plug-ins only**).
- Added 3-bar pre-roll alongside 1, 2, and 4 bars (`Pre-roll 1–4 bars`) so count-in plays the preceding mix up to your punch point and begins recording right where you started.
- Added a clear `REC` destination badge directly on the active recording track header and highlighted the TopControlBar recording destination selector so it is always clear which track will record.

## 3.4.1

- Drag vocal clips between audio tracks, including onto overlapping takes. Turn off Snap or hold Alt/Option while dragging to place a clip between grid lines.
- Drag track headers to rearrange the session or use the track menu to move a row. Duplicate a track with all clips or start an empty copy with its plug-ins and mix settings. Copies begin disarmed.
- Choose the recording destination beside Record, or in More on phones. Arming a track clears the previous arm, even in a multi-selection. A vocal take stays on that track until Stop.
- Audio count-in plays the preceding 1, 2, or 4 bars of the arrangement. Capture begins at the requested playhead position. When the count starts before the song, the click covers the missing lead-in.

- Android phones get a thumb-first studio: bottom Tracks, Mix, Add, FX, and More, large Play/Stop/Record controls, and one-tap MONOLITH effect chains such as Warmth, VocalTune, Horizon Reverb, and EchoCraft Delay.
- Fold and unfold keeps the same project, transport, and edits. Cover screens stay compact; the inner display shows the timeline and mixer together.
- Studio home starter cards use plainer language for singing over a beat, making a beat, bringing BandLab stems, or opening an empty studio.
- Phone transport now keeps time, BPM, key, and Click in reach. Landscape stays compact so the timeline is not crushed. Mixer strips no longer hide under Stereo Out, and FX opens as a full panel instead of covering the tracks.
- Cover screens, short phones, and landscape keep mixer faders and mute/solo/record on screen. Setup titles stay visible, empty lanes use shorter labels, and track mute/solo/record buttons are easier to tap.
- Phone FX, mixer, and track headers keep 44px mute/solo/record and delete targets. Narrow cover transport buttons stay at least 44px wide, and mixer strips are wide enough for those switches.
- Cover screens keep mixer filter labels, Studio home file actions, and the projects-folder path fully readable. Effect sheets scroll far enough to reach every sound card, and inspector faders stay easy to grab after rotate or fold.
- Unfolded inner displays keep two complete mixer strips on screen, including mute, solo, and record. Phone FX keeps pan, fader, and mute/solo/record pinned above the dock, and Studio home keeps Open folder, Open file, and Close on a clean header.
- Phone and cover mixers show complete channel strips instead of clipping meters or Stereo Out. Landscape keeps pan on the mixer, and arrange tools stay reachable by scrolling on narrow cover screens.
- Phone mute, solo, and record switches stay 44px even when Studio Black would otherwise shrink them. Track presets are a full tap target, Add and FX sheets leave Play visible, and short landscape no longer hides mixer or track switches under the dock.
- Phone FX keeps inserts, sends, and pan in their own scroll area so the fader and mute/solo/record stay pinned without covering those controls. Short landscape scrolls the whole FX panel so inserts stay reachable.
- Cover screens show full track names and mixer filter labels. Track color, timeline zoom, and other phone controls stay at least 44px.
- Short landscape keeps both starter tracks and their mute, solo, and record switches above the dock. Phone FX pins pan beside the fader so cover and 360px screens do not hide pan under a short insert scroller.
- Phone fader readouts stay compact so cover FX can show Stereo Out, and narrow mixer faders drop overlapping tick labels.
- Short landscape keeps pan, fader, and mute/solo/record pinned in FX, mixer switches sit fully above the dock, and cover mixers keep filter labels on one scrollable row so faders stay easy to grab.
- Studio home selects stay 44px, and Add, FX, and More sheets leave the last action fully above the dock.
- Projects folder setup keeps a full-size path field and a tappable starter-templates checkbox. Short landscape shows Browse without clipping it, and tall phone mixers use the extra height for easier faders.
- Phone and fold arrange tools keep timeline zoom on the first screen. Cover More sheets show Studio settings without clipping, setup keeps Initialize Projects Folder pinned, and landscape Studio home shows the starter cards in two columns.
- Cover and inner arrange bars keep Magnetic Snap fully on the first screen. Phone Add cards show their full labels, and unfolded setup no longer lets announcements sit under Initialize Projects Folder.
- Cover arrange bars keep Follow playhead fully on the first screen. Studio home starter cards stay fully visible on cover and landscape, and phone tool spacing no longer picks up the wider Studio Black desktop gaps.

## 3.4.0

- Studio home can start a song four ways: sing over a beat, make a beat, bring BandLab stems, or open an empty studio. A skipped setup now opens that empty studio instead of the demo mix.
- Import BandLab stems from File, Studio home, or Commands. Choose the downloaded tracks, confirm the tempo, and MONOLITH places every stem at the start of the song. A mixdown can be loaded for comparison. Shorter trimmed files are flagged because they will not line up.
- The Loops editor lists real audio in the Library folder, including starter drum, bass, and pad loops installed with the Projects Folder. Add your own loops to that folder.
- The Drums editor is a 16-step grid for the Studio Drum Kit. The piano roll is still there for detailed edits.
- Record arms the vocal track when nothing is armed. Save song writes one stereo WAV of the mix; advanced export is still available.
- Android hides YouTube beat import, Logic import, and Windows plug-in scanning, and audio settings describe the device instead of Windows WASAPI.

## 3.3.63

- Studio Home on Android brings projects, pinned templates, announcements, release notes and bug reports together. Open the MONOLITH website from Home or the File menu.
- Android checks for stable updates on startup when enabled. Tap Install Android update to download and verify the APK, then confirm installation in Android.
- Windows and Android now share one release. The first stable Android app installs separately from the temporary preview. Back up preview projects before removing it.

## 3.3.62

- Studio home brings project creation, recent sessions and announcements together in one window.
- Pin frequently used projects and templates to the top of each list. Pins are stored on this device.
- Read news, check releases and report bugs without losing your project name, search or selected template.
- Use the two section shortcuts on smaller screens. The project library stays available offline.

## 3.3.61

- Visit [monolith.fatgoats.xyz](https://monolith.fatgoats.xyz) from the startup community panel, Announcements or the File menu. The website opens in your default browser while your session stays open.

## 3.3.58

- Open Announcements beside My studio in the startup window to read studio news, browse recent release notes and join Discord.
- See known bugs and recent reports. Draft a bug report in MONOLITH, then review and submit it on GitHub.
- News refreshes automatically while the tab is visible. Saved news and bundled release notes remain available offline.

## 3.3.57

- Choose **Vector** in **Studio Settings → Appearance** for a midnight navy workspace with lime controls, cyan details, square faders and high-contrast meters.
- Studio Black remains the default. Your saved theme, workspace layout and project track colors stay intact.

## 3.3.56

- Show **Using MONOLITH** in Discord while you work solo. Turn on **Studio Settings → Appearance → Discord Rich Presence** with Discord desktop running. This is off by default and remembers your choice.
- Shares only a generic activity, not project names, files, or invite links. Turn it off in Settings to clear it; closing MONOLITH also clears the activity.

## 3.3.55

- Refreshed Studio Settings with clearer Audio, MIDI, Appearance, and Updates sections, theme-matched controls, and room to navigate on smaller screens.
- Matched File, Command Search, History, Add Track, and timeline context menus to the studio, with clearer shortcuts, selected states, and destructive actions.
- Updated Save, Software Update, Export, Plug-in Library, Project Files, Import Audio, and BPM & Key Finder to use consistent panels, labels, and actions.
- Fixed RIFF’s first-launch buttons in narrow windows. The welcome prompt steps aside while a plug-in editor is open.

## 3.3.54

- RIFF is now an animated studio companion. He blinks, winks, bops while the session plays, and replies when you say hi. He stays silent and respects reduced-motion settings.
- Choose **Enable RIFF** or **Not now** on first launch. Change your choice any time under **Studio Settings → Appearance → RIFF mascot**. Your choice is remembered, and Discord stays available with RIFF turned off.

## 3.3.53

- Pop out the Mixer, Waveform, Piano Roll, Lyrics, and Master Rack into one separate Windows editor window. The timeline keeps the rest of the studio visible and does not duplicate the detached panel.
- Switch tabs in the separate window without opening another project. Use **Dock editors** or close the window to return the editors to the timeline. The labeled resize handle remains available when docked.

## 3.3.52

- Added a clearly labeled resize handle above the Mixer, Waveform, Piano Roll, Lyrics, and Master Rack. Drag it upward for more room or use the arrow keys while it is focused.

## 3.3.51

- Incomplete WAV files are rejected instead of silently importing only the playable beginning. Replace the damaged file with a complete copy or re-export it before trying again. This also applies to WAV audio used by Logic and FL Studio imports; a failed import leaves the current session unchanged.
- Valid WAVs, including properly finalized short takes, still import normally.

## 3.3.50

- Fixed a Logic import failure when a clip's original track name differed from its displayed mixer strip name. Imported clips keep their timeline positions and source offsets. If their original strip is a return, MONOLITH puts the clips on an audio lane routed to that strip without an extra drop in level.

## 3.3.49

- Meet RIFF, the MONOLITH mascot, in the Projects Hub and workspace setup. The welcome card and File menu both link to the official MONOLITH Discord.
- Open and navigate the File menu from the keyboard. Arrow keys, Home and End move between items, and Escape returns focus to File.

## 3.3.48

- Adjust settings directly in all 31 built-in plug-in editors. Drag EQ bands, delay taps, compressor thresholds and other graph handles, or use the graphic controls with a mouse, touch, or keyboard. Graph controls, knobs and readouts stay in sync with presets and Undo.
- Live meters, spectrum and measured tempo remain read-only. The BPM Counter puts its estimate multiplier beside the readout. This update does not change audio processing or third-party plug-in editors.

## 3.3.47

- Drag the divider above the Mixer and other lower editors to give them more space, or focus the divider and use the arrow keys. The split keeps the timeline in view and remembers the size when switching tabs or restoring from an expanded editor.

## 3.3.46

- Short piano-roll previews no longer cut held notes. You can audition the same pitch again immediately after Stop or Pause.

## 3.3.45

- Recorded WAVs are placed at the timeline position where writing the take began, rather than where Record was pressed. Punch-ins land at the captured start, and stopping after a loop wrap or retrying Stop does not move the take.

## 3.3.44

- Supported surround audio now imports as stereo with fixed headroom, keeping center and surround channels audible instead of dropping them. Verified inputs include 5.1 WAV with a speaker mask, 5.1 FLAC, standard 5.1 Vorbis, and 5.1 PCM CAF with a supported speaker bitmap or MPEG 5.1 A layout. The stereo mix leaves out LFE and does not create surround tracks.
- Ambiguous or unsupported surround layouts now prompt you to export a stereo WAV. Ordinary mono and stereo keep their existing channel balance. Supported PCM CAF files also import when the data length is marked “to end of file.”

## 3.3.43

- GlueComp, LevelComp, Noise Gate, and VoxLevel can use an Aux return as a sidechain key. They read the completed Aux input before its own trim, inserts, and fader, in both playback and export. The selectors prevent feedback routes; existing looping detector assignments stay silent without interrupting the mix.

## 3.3.42

- Splitting a MIDI clip at a fractional beat keeps both halves on the same boundary, without gaps or overlaps. Notes that cross the split keep their combined length, and notes after the split keep their original timing.

## 3.3.41

- Stopping a recording no longer depends on space in the transport command queue. MONOLITH finishes writing the captured audio before adding the take to the timeline.
- If the audio callback is still finishing its last block, use Retry finishing take. The retry keeps the same recording and waits for its captured audio instead of starting a new take.

## 3.3.40

- MONOLITH blocks audio-device setting changes during count-in, recording, and while it finishes saving the take. The current audio configuration stays in use.
- Once the take has finished saving, retry the setting change in Audio Settings. A blocked change is not applied automatically.

## 3.3.39

- FL Studio imports now publish a complete project only after its audio and project files are ready. A failed or canceled import leaves no partial project in Projects or Recents.
- Logic and FL Studio imports leave an existing session open and put the finished copy in Projects. Save any unsaved edits before using Open imported project. A pristine blank session can still open a completed import automatically.
- Before opening an imported copy, MONOLITH checks that the folder, project documents, and required audio still match. A copy that cannot be verified won't replace an edited session.

## 3.3.38

- Redesigned all 31 built-in insert editors with effect-specific displays and grouped controls. The new panels fit smaller windows and are keyboard accessible. Existing session settings, audio processing, and third-party plug-in windows are unchanged.
- Reordering tracks no longer sends incoming MIDI to a different instrument. Held notes follow their original track through reordering and Undo, and late messages from a previous project are ignored.

## 3.3.37

- Muting a VCA group now silences its pre-fader sends during playback and export, even when Solo is off. Turning down the VCA fader without muting still preserves pre-fader sends.
- The first click on an empty piano-roll cell now adds a note after Shift, Ctrl, or Command selection of an existing note.

## 3.3.36

- Saving a project or preset and exporting audio no longer silently use default values when a running third-party plug-in fails to report a writable control. MONOLITH stops the affected operation and leaves the last saved project and earlier bounces untouched.
- Checked captures preserve all verified writable controls, including plug-ins with more than 512 controls. The ordinary plug-in control display is unchanged.

## 3.3.35

- The Export audio dialog now shows render and encoding progress and lets you cancel before publishing. Cancel removes the current bounce's temporary files, not previous exports.
- If publishing has started, MONOLITH shows the actual result instead of reporting the bounce as canceled. The app asks you to cancel the bounce or let it finish before closing.

## 3.3.34

- Large bounces can export without holding every stem in RAM. Above 256 MiB of captured stereo audio, MONOLITH uses private temporary disk space. Source audio, plug-ins, and the rest of the app still use memory separately.
- Track Stems no longer allocate an unused master buffer. WAV, FLAC, and MP3 keep the same sound and normalization whether the bounce uses memory or temporary disk space.
- If a temporary write or encoder fails, MONOLITH removes its temporary files and does not publish a partial stem set. Existing exports stay untouched.

## 3.3.33

- Soloing an Aux return or VCA group now plays the intended tracks instead of silencing the mix. Nested buses and required output routes stay active in both playback and audio exports.
- Soloing a send return keeps its wet feed without printing unrelated dry audio. Sidechain keys can still drive an effect without becoming audible, and turning a VCA down does not mute its pre-fader sends.
- Ordinary playback without Solos is unchanged. This update does not change the Logic Clean Playback policy or timeline dimming.

## 3.3.32

- Export no longer replaces existing recordings or earlier bounces. A repeated master gets a numbered filename in the selected folder.
- Track Stems and Bus Stems now appear together in a new numbered folder. Tracks with similar names still get distinct files, and Show in Folder opens the completed batch.
- MP3 export uses private temporary files. If encoding fails, MONOLITH leaves earlier exports alone and does not publish an incomplete set.

## 3.3.31

- Audio export now checks the current state of running third-party effects before beginning a bounce. If a previously active effect cannot be read, MONOLITH stops instead of silently bouncing with older settings. Existing exported files stay unchanged.
- Bypassed third-party effects export dry without starting an offline plug-in worker. Exporting a mix from Clean Playback still uses the captured effects if you choose to include them.
- If an offline plug-in rejects its saved state, stops responding, or fails while processing a block, the bounce now stops before publishing the master or any stems. Existing outputs are left unchanged. Live playback's recovery behavior is unchanged.

## 3.3.30

- Undoing Skip or a replacement in imported plug-in assignments now restores each effect's own live settings. Grouped changes keep settings separate for each track and leave already-correct assignments untouched.
- Canceling an assignment change or encountering an unreadable plug-in leaves the current assignments in place.
- In Logic Clean Playback, undoing an unrelated edit no longer resets settings on an effect you restored. Intentional preset edits still undo and redo normally, and Clean Playback does not start dormant effects.

## 3.3.29

- Applying a track preset now preserves the current track's third-party plug-in settings for Undo. Newer settings on either side survive when you Undo or Redo the change.
- If the outgoing plug-ins cannot confirm their settings, MONOLITH leaves the current track in place. Canceling a pending Apply does not change the track, project files, or Undo history.

## 3.3.28

- Undoing the removal of a third-party effect or deletion of its track restores the effect's most recent settings, including changes that had not been saved. Redo and Undo preserve newer changes too.
- If MONOLITH cannot confirm the settings before removal, it leaves the effect or track in place. Effects that were genuinely missing can still be removed or restored with their saved settings intact.
- Deleting multiple tracks and undoing it preserves their effects, routing, and automation without changing unrelated tracks.

## 3.3.27

- Export JSON Backup now includes the project's current third-party plug-in settings, even when they have not been saved to the project yet.
- A failed plug-in capture or a project switch during export stops the download rather than creating a backup with older settings. Export does not save the project or change undo history.
- JSON backups still include project data and media references only, not recordings. Keep the original project folder to retain its audio.

## 3.3.26

- Save, Save As, Save Copy, and edit recovery no longer overwrite a project with older settings after a running plug-in stops responding or fails to save its state. MONOLITH leaves the previously saved files intact and reports the problem.
- MONOLITH rejects a plug-in capture if its writable controls change during the read. You can stop moving the control and retry without closing the editor.
- A plug-in that was unavailable when the project opened keeps its existing preset, so you can still save unrelated edits.

## 3.3.25

- Switching a Logic import from Full Logic Mix to Clean Playback keeps the live third-party plug-in settings. Switching back restores those settings instead of the ones that came with the import.
- Clean Playback still leaves those effects out of the audio path. You can save while in Clean Playback without waking dormant plug-ins or losing settings captured from Full Logic Mix.
- If MONOLITH cannot capture the running effects before switching, it keeps the current mix active and explains why it could not switch.

## 3.3.24

- MONOLITH checks for edits in third-party plug-in windows before closing, switching projects, or updating. Changes to writable controls now trigger the save prompt even if the project timeline was unchanged.
- If the plug-in cannot confirm its settings, MONOLITH asks you what to do instead of assuming there were no edits. A timed-out open no longer leaves an untracked new editor behind.
- While a Logic or FL Studio import is switching projects, the outgoing project's plug-in editors cannot reopen. Editing is available again after the import completes, fails, or is canceled.

## 3.3.23

- Opening a saved project or a copy now starts fresh third-party plug-in instances and loads that project's own settings. Saving a copy no longer picks up newer settings from the original.
- Projects restored through Recovery load their own saved plug-in settings. Editing the restored copy does not change the original session or the recovery snapshot.
- Switching to a project with fewer tracks now releases the old plug-in workers on removed tracks without waiting for them on the audio thread.

## 3.3.22

- Logic projects can now import PCM CAF audio and supported Apple Lossless CAF files. For an unsupported CAF variant, re-export that audio as WAV or AIFF and retry.
- Logic import now publishes a project only once all required audio and the project document are ready. A failed import leaves no partial project or Recents entry.
- Edits or Saves made while importing stay with the current song. A copy that finishes after those edits remains separate rather than switching you out of the current song.

## 3.3.21

- Projects, Resume, and opening a linked project file now validate the project before asking whether to replace unsaved work. Invalid or changed files leave the current session, undo history, and Recents intact.
- The Projects folder picker recognizes renamed MONOLITH folders before searching for nearby Logic or FL Studio projects. Standalone JSON backups are still available through Import JSON.
- Creating a project from a template now rejects invalid project data and required audio that cannot play its first frame. Failed copies leave the template, current work, and Recents unchanged.
- When Save is queued during template creation, it still targets the original project. Edits made while copying stay in the original project; a finished copy remains separate unless it was opened.

## 3.3.20

- Restore unsaved session asks before replacing edits and appears even if you skipped Projects setup.
- Saving or copying another project does not erase a pending update backup. A successful save of the recovered session clears only its own backup, not one created later in a different window. On Windows this check survives a recent backup filename being reused.
- If an older backup is still waiting and another update would need to back up unsaved work, MONOLITH asks you to save first rather than overwriting the earlier session.

## 3.3.19

- Opening a project folder or importing a JSON backup now checks the project before asking whether to replace unsaved work. Invalid or canceled imports leave the current session and undo history intact.
- Importing a JSON backup starts a separate working session. For backups that need audio, select the source project folder; MONOLITH copies its media without changing the source, even if the original project document is missing.
- Import rejects missing audio and files that cannot play their first frame. Optional waveform caches do not block import.
- Restoring a backup with the same long title gives the working copy a distinct name that can be saved as offered.
- Export JSON still saves project settings and media references only; it does not include audio files.

## 3.3.18

- Save As and Save Copy preserve the suggested v2 or Copy suffix even for long titles. If a new name resolves to the current project’s folder, MONOLITH asks for another name instead of saving over the original.
- Ordinary Save still updates the current project, and the first Save can name its own temporary session in place.

## 3.3.17

- Save prevents two windows from writing to the same project at once. Backups and project documents are staged separately, and failed writes preserve the earlier revision where rollback succeeds.
- An older window can no longer overwrite a newer save in the original project, recreate a project moved to Trash, or save into a replacement folder. Unsaved edits stay open so you can recover or retry them.
- Save As still lets you keep a separate version after another window saves newer edits to the same folder. If the original folder was replaced, project copies, templates and recovery snapshots refuse to copy audio from the replacement.
- Trash and Restore respect an active save. New copies and recovered projects keep the identity of the folder they actually created.

## 3.3.16

- Projects now moves inactive projects and templates to a reversible local Trash after confirmation. Restore preserves the entire project folder, including recordings and notes, and never replaces a project already using the name. The open project cannot be moved to Trash.
- Save As and Save Copy check that the new project has all its referenced audio, including take lanes, beats, and references. If a file is missing, the original stays open and no incomplete copy appears in Projects.
- New copies cannot be created inside the source project’s media folders. Ordinary Save in place is unchanged, and missing waveform caches do not block copies.

## 3.3.15

- Save As now leaves the source project folder intact, including saved projects named Untitled Session or Empty Studio Session.
- Save As and Save Copy require a new destination rather than replacing an existing project. Save Copy cannot target the source. Ordinary Save still updates your current project in place.

## 3.3.14

- Typing lyrics, changing A/B monitoring, and other document-only edits no longer rebuild the audio engine. Audio and playback edits still update it.
- Lyric Undo and Redo no longer copy the entire project or change A/B, track selection, or routing. Saving creates a boundary so later lyric or tempo edits do not merge into the earlier edit.
- Saving a template captures the current project, including unsaved edits and live plug-in settings. New projects from templates get independent plug-in instances, so changing the source cannot affect the copy.
- Creating projects and templates runs in the background. Duplicate project names get numbered copies, and bundled starter templates are protected from overwrite.
- New projects, templates, and Save As copies appear only after all files are ready. If a competing project takes the same name, it is not overwritten. Ordinary Save and explicitly confirmed overwrite keep their behavior.
- Unfinished scratch projects do not replace the Resume choice. A newly created project appears in Recents after it opens successfully.

## 3.3.13

- Reference imports keep Save and Undo consistent. Failed or late imports leave the previous reference intact and cannot appear in another project.
- The live true-peak meter measures inter-sample peaks rather than reusing sample-peak readings. Stopping or switching sources clears stale peaks without erasing integrated loudness.
- A/B level matching uses the saved target, limits positive gain to +6 dB, and keeps the level-matched reference at or below −1 dBTP. Turning matching off leaves the reference unchanged after the transition.
- A/B and level-match switches use a quick fade to avoid clicks. Reference monitoring does not change the exported master.
- The accepted A/B selection survives device rebuilds. A rejected project or missing reference leaves the current mix playing, and commands from that rejected project cannot switch it.

## 3.3.12

- Overlapping saves now write in the order you request them, so an older save cannot overwrite newer edits. A failed save leaves your changes open for the next retry.
- Save failures stay visible with Retry save and Save As options. Save and close no longer closes the app when the write fails.
- Projects → Recovery adds opt-in local copies of unsaved work and referenced audio. Recovery is off by default, backs up while the project is idle, and is limited to three copies per editing session, twelve total, and 2 GiB.
- A recovery opens as a new project without replacing the original. Invalid or canceled restores do not change which project opens next, unfinished copies stay out of Projects, and each completed backup copies the current audio.

## 3.3.11

- MIDI notes play at their intended sample in both live playback and bounce, even when the audio buffer size changes.
- Starting or seeking into a chord restores held notes without replaying earlier drum hits. Held controller notes survive loop wraps.
- Changing controller routing releases old live keys without cutting unrelated timeline notes. Virtual keys apply transpose and velocity shaping only once.
- MIDI input timing now offers As played and straight or triplet grids. The default stays at sixteenth notes.
- Splitting a vocal take folder keeps both halves editable, with the chosen takes and source timing intact.
- Comping swipes work in either direction and take one undo. Waveforms preview the actual chosen takes.
- Extending a trimmed comp restores the untouched portions of the original take choices.
- Logic and FL Studio previews show the source window that actually plays, with transient markers at the right beats.
- Multi-stem import keeps playable files aligned when one file fails. Undo preserves edits made while decoding, and late imports cannot land in another project.
- Stem import shows the current file and progress. Finish after this file keeps completed stems, and saving waits for the batch to finish.

## 3.3.10

- Starting MIDI recording uses the armed instrument and preserves manual routing, channel, and MIDI thru settings.
- MIDI Settings confirms real connection and disconnection before changing the checkbox, and shows the device error if a connection is rejected.
- MIDI recording captures how long keys are held, including sustain pedal and Stop behavior.
- Undo or redo a completed MIDI take in one step without changing other edits you made during the take.
- Piano-roll keys release cleanly when you drag away or leave the window. Hovering does not interrupt a note played by your controller.
- Trimming MIDI preserves the timing of remaining notes, and splitting preserves the tail of a note that crosses the split.
- The piano roll spans all 128 MIDI notes and keeps drum, bass, and chord notes visible, including on compact screens.
- Quantize and Humanize keep selected notes in playable clip bounds, without collapsing repeated hits onto the same beat.
- Piano-roll shortcuts stay with the editor. After Quantize, Backspace deletes selected notes, not the whole clip.
- Editing velocity no longer drops notes arriving during an overdub. The recording clip is protected from deletion until the take finishes.

## 3.3.9

- Fixed the desktop MIDI connection to the piano roll. MIDI note events from the desktop audio engine reach the key display and the armed clip again.

- Logic imports preserve the physical stereo output’s mute setting, so enabling the full mix no longer silences an otherwise audible project. Imported instrument metronomes stay bypassed unless you enable them. Existing MONOLITH sessions keep their saved settings.

## 3.3.8

- Aux routing: Reordering linked returns no longer changes playback or the exported mix. Feedback loops keep the last valid playback graph and block export until routing is corrected.
- Session memory: Closing or switching projects releases unused decoded audio. Active playback and exports keep the buffers they still need.
- MIDI recording: Notes land in the clip under the playhead, rather than the first clip on the track. Recording respects neighboring clips and loop boundaries.
- Saving a take: Saving, opening another project, or closing waits for the recording file to finish. If writing the take fails, recovery guidance stays visible and the scratch files are preserved.
- Starting a take: MONOLITH checks that it can open a new WAV before starting the recording. A duplicate start cannot overwrite an existing take.
- Interrupted recordings: The disk writer checkpoints WAV headers about once a second, so a stopped process can leave earlier completed audio readable. This is not a full-project or power-loss recovery guarantee.
- CLAP plug-ins: Tempo-synced effects receive the correct tempo, rejected processing blocks pass through dry without a level spike, and stopped-transport edits are saved when the plug-in supports flushing outside playback.
- Installer verification: The built-in updater checks the official release, file size, and SHA-256 before launching the installer.
- Update and restart: Updates wait for recording and saving to finish. If verification fails, the project stays open and the error and retry controls remain visible on compact windows.
- Recovery and settings: Replacement files are staged and synced before being moved into place, so a failed write cannot delete the last good copy first.

## 3.3.7

- Audio imported at a different sample rate keeps its original timing and duration. Conversion now preserves the end of the file instead of dropping the last samples.
- If an older version already shifted or trimmed a clip during import, reimport it from the original audio file to recover the affected samples.

## 3.3.6

- Fixed a crash and scrambled stereo monitoring or audio recording when the input and output run at different sample rates. Incoming audio now keeps its place across short loop blocks.
- Reconnected split VST3 processors and native editors. Changes from native knobs are queued so a busy audio block no longer loses the final value.
- FL Studio imports now match installed VST3 and CLAP effects by component ID before using display names. Reopening Imported Plug-in Assignments can resolve missing effects after a rescan while preserving each slot’s original preset.
- Holding R no longer repeatedly starts and stops recording. Space and other transport keys no longer override focused dialog controls.
- Track and bus stems preserve the mix’s relative levels by default. Choosing an export folder no longer resets the filename prefix or sample rate.
- Windows releases check version alignment, test the installed payload, and include the version’s changelog.

## 3.3.5

- The startup screen features the MONOLITH × AWAKE holographic disc and black sleeve. The disc slides out and spins under shifting light. Reduced motion shows the artwork at rest.

## 3.3.4

- Opening a plug-in selects its track and shows the track and insert position. Duplicate slot IDs in older projects are repaired on open.
- Clean playback starts dry. Open or enable individual inserts to hear them while editing. They stay active after closing the editor until bypassed or the session or mode changes. Explicit bypass is respected.
- Knob changes reach the engine during continuous drags.

## 3.3.3

- Existing and new Logic imports open in Clean playback. It routes tracks directly to master without inserts, sends, volume automation or positive region boosts. File → Enable full Logic mix restores processing for the session. Saved settings and exports keep the full mix.
- Live Logic monitoring applies a linked peak ceiling of approximately −12 dBFS. Begin at low device volume.
- Playback supports 256 channels including buses and master. Live track meters still report the first 32. Pressing Play on an unchanged Logic session reuses the prepared audio.

## 3.3.2

- A persistent loader shows elapsed time during background audio preparation. Audio ready appears once the output callback confirms the session.
- If output is unavailable, open Audio settings and retry without importing again.

## 3.3.1

- Logic imports open the saved session directly. Project discovery and native audio preparation run in the background, and a slow engine no longer keeps the import dialog open.
- Reopen existing imports from Projects. Missing meters fall back to 4/4, and long arrangements use a lighter timeline grid.
- Pending audio edits share one follow-up sync. Opening, playback and recording surface sync failures.

## 3.3.0

- Review imported plug-ins by source, search tracks and presets, inspect affected slots and undo changes before applying them.
- Logic import now shows the current stage, plug-in checks and progress by unique audio file through session loading.

## 3.2.0

- Logic and FL Studio imports now recognize 17 Logic and Waves insert families, including abbreviated names and channel variants. Opening Imported plug-in assignments also suggests replacements for unresolved slots. Skipped and manually assigned slots retain their choices.
- Added Prism EQ, Contour, Twin, Atrium, Level, Latch, Rail, Edge, Ember, Vox Level, Mirror, Air, Pulse BPM Counter and Tick. PitchShift, VocalTune and Sample Offset handle the remaining three families.
- These are MONOLITH implementations with their own defaults. Check the sound of each imported insert before mixing. Original source data is retained for reassignment.
- Pulse estimates tempo from track meter transients during playback. Tick generates a beat-synced click during playback and export. Rail has three independently switchable pedals.

## 3.1.13

- Removed the glowing dust around the startup disc using the original studio desk artwork.

## 3.1.12

- Choose Speed Up or Slow Down for a tape-style speed fade, or use an S-curve crossfade alongside linear and equal-power curves.

- Added a timeline Fade tool. Drag within either end of an audio clip to draw a fade, drag within a fade vertically to bend its curve, or drag its handle to resize it. Ctrl+Shift temporarily enables the tool. Alt-click removes a fade.
- Drag across the shared edge of touching audio clips to create an equal-power crossfade. The incoming clip moves to create the overlap.

## 3.1.11

- Drag built-in plug-in title bars to position editors across the studio. Clicking an editor brings it forward.
- VST3 and CLAP editors open over the studio as owned Windows windows. Move them to another display, minimize them, or reopen the insert to restore a minimized editor.

## 3.1.10

- Redesigned the Updates page with installed release artwork, update status, and a switch for startup checks.
- Added offline release notes and a shortcut to review an available update before installing.

## 3.1.9

- Added native Pulse Tremolo, Grain Crusher and Sample Offset effects and their MONOLITH editors.
- Expanded Logic stock-name matching for supported effects in Logic and FL Studio imports. See [coverage](docs/logic-plugin-coverage.md) for the current mappings and outstanding catalog.
- Redesigned the assignments dialog with a separate replacement panel and reversible Don’t assign action. Skipped slots retain their original data and stay out of the audio graph.

## 3.1.8

- Choose Windows default in Audio settings to follow the system playback device.
- Fixed the recording count-in selector losing focus on click.
- Added confirmation before deleting timeline tracks and visible track volume sliders with dB readouts.
- Draw cycles in either direction in the upper ruler, move the whole range or resize either end. Click the range or press C to toggle it. Alt-drag bypasses snapping. Audio callbacks split at cycle boundaries for accurate repeats.

## 3.1.7

- On Windows, closing the main studio window saves its position, size and maximized state for the next launch.

## 3.1.6

- Redesigned Studio Settings with dedicated Audio, MIDI, Appearance and Updates pages, a desktop sidebar and compact navigation on smaller screens. Hardware refresh is available on both device pages.
- Swapped File and Commands in the transport toolbar.

## 3.1.5

- Updated the startup screen with panoramic studio desk artwork. Compact windows frame the sleeve and disc, while wider windows progressively reveal the speakers and surrounding equipment. The spinning disc stays aligned during resizing.

## 3.1.4

- Drag an audio or MIDI track by its grip or name and drop above or below another track to change timeline order. The order is saved with the project and supports Undo and Redo.

## 3.1.3

- Removed the light/dark mode button from the transport toolbar. Appearance controls remain available in Studio Settings.

## 3.1.2

- The toolbar has one Save button. It prompts for project details on the first unnamed save and saves named projects in place.
- Combined audio file import with the Track menu. Removed the Global Tempo and clip gain controls from the timeline toolbar, and removed New Clip, duplicate snap, selection text and the theme shortcut from the edit bar.

## 3.1.1

- Studio Black is the initial theme on upgrade and on new installs. Subsequent theme selections persist.
- Removed the Studio menu panel. Its commands are available from the toolbar and command search.
- Space controls playback and finishes active takes after clicking studio controls. Text fields continue to accept spaces.
- Upscaled the studio desk splash to 3840 × 2160 and adapted the spinning disc to display density.

## 3.1.0

- Added Studio Black with graphite panels, walnut trim, brushed-metal controls and cyan meters. New installations start in Studio Black. Saved theme choices are respected.
- The theme button opens the appearance section of Studio Settings. The project library now uses the studio desk artwork in Studio Black.
- Moved channel names and group selectors to the top of each mixer strip, widened the default strips, and made room for faders and channel switches.
- Expanded the mixer plug-in picker beyond the insert list and added Escape to dismiss it.
- Adapted transport spacing and Save controls to the available width.

## 3.0.6

- Removed the light trails and sparkles from startup. The CD now eases into a steady spin that continues through the fade into the studio.
- Stabilized the rim and center of the disc and softened the shadow as it slides out.

## 3.0.5

- The startup screen now shows the full MONOLITH studio desk. The disc slides out of its sleeve, spins with trails of light and settles back into the original artwork. Reduced-motion mode shows the still image.

## 3.0.4

- The MONOLITH emblem fills the entire sleeve. The wordmark and loading progress sit below the sleeve and CD.

## 3.0.3

- Centered the MONOLITH emblem and wordmark on a sunset cover. Matching waveform artwork spans the spinning CD and full-screen panorama.
- Reduced-motion mode keeps the artwork still.

## 3.0.2

- Replaced the water splash with an animated record sleeve featuring the original MONOLITH wordmark, spinning label, and live startup progress. Reduced-motion mode shows the static sleeve.

## 3.0.1

- Combined timeline editing, zoom, fit and follow controls into one horizontally scrollable row.
- The studio command menu starts collapsed. Use its menu button to expand or collapse it.

## 3.0.0

- Redesigned the workspace rail, transport, timeline, mixer, editor tabs and floating panels with coordinated surfaces and compact layouts.
- Added channel search in the mixer and a centered lyric editor with a live word count.
- Added a persistent card view to the project and template library.
- Fixed Escape closing a shared settings panel behind a nested dialog.
- Added a searchable Session map with track lanes, clickable clips and section jumps.
- Added lyrics to command search and prevented the command palette from opening over another dialog.

## 2.25.0

- Refreshed the import assignment dialog, added Waves Stereo matching and mapped Logic dynamics and channel EQ to the stock processors.
- Clamped the de-esser detector frequency for lower sample rates.
- Added a full-screen water sweep and rising wordmark reveal on launch.

## 2.24.2

- Added Show all, Fixed, and Needs fixing filters for Logic Pro and FL Studio plug-in assignments. An assigned plug-in can still have a preset that needs manual recall.
- Grouped unassigned slots by source plug-in. A single replacement updates every matching slot and preserves each track’s original preset and insert order.
- Verified matching FL Studio VST3 and CLAP wrapper state before restoring it per slot. Retained unsupported source state for manual recall.
- Applied project-wide replacements as one undoable edit, including when multiple tracks are selected.

## 2.24.1

- Prevented the Arrange toolbar’s selected-clip actions from overlapping snap and zoom. Controls wrap within the available workspace.
- Replaced Follow Playhead, Fit Song, Fit Selection and Reset Zoom text with labeled icons. Follow Playhead shows its active state.

## 2.24.0

- Adapted the transport, arrange toolbar, inspector, editor drawer, Master Rack and mixer to the space available in the window. The editor drawer starts collapsed in compact windows to leave room for the timeline.
- Kept the mixer controls and stock plug-in editors reachable with scrolling in shorter windows, and fit shared dialogs to the visible viewport.
- Added an animated sequencer grid, orbiting lights, a spectrum display, and a staged MONOLITH logo reveal to the startup screen. The real startup meter and reduced-motion support remain available.

## 2.23.2

- Centered the standalone FL Studio fruit in the File menu and project format picker.
- Aligned every File menu entry to common icon, label, and keyboard shortcut columns.

## 2.23.1

- Added the Logic Pro and FL Studio product icons to the Project menu and the format picker shown when a folder contains both kinds of projects.
- Kept one menu entry per DAW, with file and folder choices under each. The file choices show the supported extension.
- Updated the Logic Pro import instructions to match the menu.

Logic Pro icon by Apple. FL Studio fruit logo by Image-Line.
