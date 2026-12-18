// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"github.com/loov/logicx"
	"howett.net/plist"
	"math"
	"os"
	"path/filepath"
	"strings"
)

// Logic stores bar one ten 4/4 bars into its absolute tick timeline.
const logicBarOneTick = 38_400
const ticksPerQuarter = 960

type clip struct {
	Name, Track, Path                                   string
	Beat, OffsetSeconds, Seconds, Gain, FadeIn, FadeOut float64
	Mute                                                bool
}
type effect struct {
	Role string
	logicx.AudioUnit
	Raw        []byte
	WavesName  string   `json:",omitempty"`
	WavesState []byte   `json:",omitempty"`
	GainDb     *float32 `json:",omitempty"`
}

func readEffect(unit logicx.AudioUnit) effect {
	d := unit.SourceRecord()
	fx := effect{AudioUnit: unit, Raw: d}
	if unit.Manufacturer == "EMAG" && unit.Name == "Gain" && len(d) >= 220 && string(d[184:192]) == "GAMETSPP" {
		gain := math.Float32frombits(binary.LittleEndian.Uint32(d[200:204]))
		if gain >= -96 && gain <= 24 {
			fx.GainDb = &gain
		}
	}
	start, end := bytes.Index(d, []byte("<?xml")), bytes.Index(d, []byte("</plist>"))
	if start >= 0 && end > start {
		var state map[string]any
		if _, err := plist.Unmarshal(d[start:end+8], &state); err == nil {
			if chunk, ok := state["Waves_XPst"].([]byte); ok {
				fx.WavesState = chunk
				var tree struct {
					Name string `xml:"Preset>PresetHeader>PluginName"`
				}
				a := bytes.Index(chunk, []byte("<PresetChunkXMLTree"))
				z := bytes.Index(chunk, []byte("</PresetChunkXMLTree>"))
				if a >= 0 && z > a && xml.Unmarshal(chunk[a:z+len("</PresetChunkXMLTree>")], &tree) == nil {
					fx.WavesName = tree.Name
				}
			}
		}
	}
	return fx
}

type strip struct {
	Kind          logicx.TrackKind
	Input, Output int16
	Sends         []logicx.Send
	Automation    []logicx.AutomationPoint
	Name          string
	PlacementKey  string `json:",omitempty"`
	FX            []effect
	Volume, Pan   float64
	Mute, Solo    bool
}
type session struct {
	Original []byte
	Name     string
	BPM      float64
	Meter    [2]uint64
	Tracks   []strip
	Clips    []clip
	Warnings []string
}

// AppleSingle transports the data fork in entry 1. AppleDouble metadata
// travels separately from that fork and cannot reconstruct the arrangement.
func projectPayload(raw []byte) ([]byte, error) {
	if len(raw) < 4 {
		return nil, fmt.Errorf("project contains only %d bytes; copy the complete project from the original Mac", len(raw))
	}
	switch binary.BigEndian.Uint32(raw[:4]) {
	case 0x00051607:
		return nil, fmt.Errorf("this is AppleDouble metadata; select the matching project without the ._ prefix")
	case 0x00051600:
		if len(raw) < 26 {
			return nil, fmt.Errorf("truncated AppleSingle project header")
		}
		count := int(binary.BigEndian.Uint16(raw[24:26]))
		if count > (len(raw)-26)/12 {
			return nil, fmt.Errorf("truncated AppleSingle entry table")
		}
		for i := 0; i < count; i++ {
			entry := raw[26+i*12 : 26+(i+1)*12]
			if binary.BigEndian.Uint32(entry[:4]) != 1 {
				continue
			}
			start := uint64(binary.BigEndian.Uint32(entry[4:8]))
			end := start + uint64(binary.BigEndian.Uint32(entry[8:12]))
			if start < uint64(26+12*count) || end > uint64(len(raw)) {
				return nil, fmt.Errorf("invalid AppleSingle data fork bounds")
			}
			return raw[start:end], nil
		}
		return nil, fmt.Errorf("AppleSingle file has no project data fork")
	}
	return raw, nil
}

// SMB maps filename characters reserved on Windows into the private use area.
func mediaKey(name string) string {
	return strings.ToLower(strings.NewReplacer("\uf020", "\"", "\uf021", "*", "\uf022", ":", "\uf023", "<", "\uf024", ">", "\uf025", "?", "\uf026", "\\", "\uf027", "|").Replace(name))
}
func read(root string) (*session, error) {
	info, err := os.Stat(root)
	if err != nil {
		return nil, err
	}
	var b *logicx.Bundle
	mediaRoot := root
	if info.IsDir() {
		b, err = logicx.OpenBundle(root)
	} else {
		raw, e := os.ReadFile(root)
		if e != nil {
			return nil, e
		}
		if len(raw) >= 4 && string(raw[:4]) == "PK\x03\x04" {
			return nil, fmt.Errorf("this project is a ZIP archive; extract the complete .logicx folder and import that folder")
		}
		raw, e = projectPayload(raw)
		if e != nil {
			return nil, e
		}
		if bytes.HasPrefix(raw, []byte("bplist00")) || bytes.HasPrefix(bytes.TrimSpace(raw), []byte("<?xml")) {
			return nil, fmt.Errorf("this is a property list. Select the original Logic package containing Alternatives and ProjectData")
		}
		p, e := logicx.ParseProjectData(raw)
		if e != nil {
			prefix := raw
			if len(prefix) > 16 {
				prefix = prefix[:16]
			}
			return nil, fmt.Errorf("cannot decode %s (%d bytes, header % X): %w. If this is the original file, share these details or a project-only sample for format identification", info.Name(), len(raw), prefix, e)
		}
		mediaRoot = filepath.Dir(root)
		metadata := logicx.Metadata{TimeSignature: [2]uint64{4, 4}}
		if data, e := os.ReadFile(filepath.Join(mediaRoot, "MetaData.plist")); e == nil {
			if m, e := logicx.ParseMetadata(data); e == nil {
				metadata = m
			}
		}
		b = &logicx.Bundle{Name: strings.TrimSuffix(info.Name(), filepath.Ext(root)), Alternatives: []logicx.Alternative{{Metadata: metadata, Project: p}}}
	}
	if err != nil {
		return nil, err
	}
	a := b.Alternatives[0]
	p := a.Project
	original, err := p.MarshalBinary()
	if err != nil {
		return nil, err
	}
	p.ReadLegacyRegions()
	s := &session{Original: original, Name: b.Name, BPM: a.Metadata.BPM, Meter: a.Metadata.TimeSignature, Tracks: []strip{}, Clips: []clip{}, Warnings: []string{}}
	if len(b.Alternatives) > 1 {
		s.Warnings = append(s.Warnings, "Reading project alternative "+a.Name)
	}
	if len(p.TempoChanges) > 0 {
		s.BPM = p.TempoChanges[0].BPM
	}
	for _, t := range p.TempoChanges {
		if math.Abs(t.BPM-s.BPM) > .001 {
			return nil, fmt.Errorf("variable-tempo placement is not supported for this project")
		}
	}
	if s.BPM <= 0 {
		return nil, fmt.Errorf("missing project tempo")
	}
	if len(p.Sequences) > 0 {
		s.Warnings = append(s.Warnings, "MIDI sequences and software instruments are omitted")
	}
	seen := map[string]bool{}
	tracks := p.Tracks
	if len(p.ArrangeTracks) > 0 {
		tracks = p.ImportRows()
	}
	used := map[uint16]bool{}
	if len(p.ArrangeTracks) > 0 {
		for _, t := range tracks {
			used[t.SourceStrip()] = true
		}
		for _, t := range p.Tracks {
			if used[t.SourceStrip()] {
				continue
			}
			keep := len(t.MIDIFX) > 0 || t.Instrument != nil || len(t.AudioFX) > 0 || t.Kind == logicx.TrackKindAux || t.Kind == logicx.TrackKindMaster || t.Kind == logicx.TrackKindOutput && t.Name == "Output 1-2"
			if keep {
				tracks = append(tracks, t)
			}
		}
	}
	for _, t := range tracks {
		if seen[t.Name] {
			return nil, fmt.Errorf("ambiguous channel strip %q", t.Name)
		}
		seen[t.Name] = true
		v := t.VolumeDB()
		if math.IsInf(v, 0) {
			v = -90
		}
		stripName := t.Name
		if t.Kind == logicx.TrackKindAux && t.TrackName != "" {
			stripName += " · " + t.TrackName
		}
		ch := strip{Name: stripName, PlacementKey: t.Name, Kind: t.Kind, Input: t.Input, Output: t.Output, Sends: t.Sends, Automation: t.Automation, Volume: v, Pan: float64(t.Pan) / 64, Mute: t.Mute, Solo: t.Solo}
		if t.Instrument != nil {
			fx := readEffect(*t.Instrument)
			fx.Role = "instrument"
			ch.FX = append(ch.FX, fx)
		}
		for _, unit := range t.MIDIFX {
			fx := readEffect(unit)
			fx.Role = "MIDI effect"
			ch.FX = append(ch.FX, fx)
		}
		for _, fx := range t.AudioFX {
			ch.FX = append(ch.FX, readEffect(fx))
		}
		s.Tracks = append(s.Tracks, ch)
	}
	// Resolve local media only; never follow an absolute path stored on the originating Mac.
	candidates := map[string][]string{}
	dirs := []string{mediaRoot}
	if info.IsDir() {
		dirs = append(dirs, filepath.Join(filepath.Dir(root), "Audio Files"), filepath.Join(filepath.Dir(root), "Media"))
	}
	for _, dir := range dirs {
		local := map[string][]string{}
		filepath.WalkDir(dir, func(path string, d os.DirEntry, e error) error {
			if e == nil && !d.IsDir() && d.Type().IsRegular() {
				k := mediaKey(d.Name())
				local[k] = append(local[k], path)
			}
			return nil
		})
		for k, v := range local {
			if len(candidates[k]) == 0 {
				candidates[k] = v
			}
		}
	}
	for _, v := range p.AudioPlacements {
		f := p.RegionFile(v.Region)
		if f == nil || f.SampleRate == 0 || !seen[v.Track] {
			return nil, fmt.Errorf("unresolved audio placement on track %q", v.Track)
		}
		r := p.AudioRegions[v.Region]
		paths := candidates[mediaKey(f.Name)]
		if len(paths) != 1 {
			return nil, fmt.Errorf("expected one local copy of %q, found %d; include the original Audio Files folder", f.Name, len(paths))
		}
		if v.Loop != 0 {
			return nil, fmt.Errorf("looped region %q requires rendering or unrolling in Logic", r.Name)
		}
		beat := (float64(v.Position) - logicBarOneTick + float64(v.Fraction)/65536) / ticksPerQuarter
		if beat < 0 {
			return nil, fmt.Errorf("region before project start: %s", r.Name)
		}
		s.Clips = append(s.Clips, clip{r.Name, v.Track, paths[0], beat, float64(r.Offset) / float64(f.SampleRate), float64(r.Frames) / float64(f.SampleRate), float64(v.Gain), float64(v.FadeIn) / 1000, float64(v.FadeOut) / 1000, v.Mute})
	}
	if len(s.Clips) == 0 {
		return nil, fmt.Errorf("no supported audio placements in project")
	}
	return s, nil
}
func main() {
	if len(os.Args) != 2 {
		os.Exit(2)
	}
	s, e := read(os.Args[1])
	if e == nil {
		e = json.NewEncoder(os.Stdout).Encode(s)
	}
	if e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
