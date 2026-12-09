// SPDX-License-Identifier: GPL-3.0-or-later
package logicx

import (
	"encoding/binary"
	"fmt"
)

// RegionFile joins the decoded region and audio-bin record by Logic's file ID.
func (p *ProjectData) RegionFile(index int) *AudioFile {
	if index < 0 || index >= len(p.AudioRegions) {
		return nil
	}
	key := binary.LittleEndian.Uint32(p.AudioRegions[index].chunk.Header[audioRegionFile:])
	for i := range p.AudioFiles {
		if binary.LittleEndian.Uint32(p.AudioFiles[i].chunk.Header[audioRegionFile:]) == key {
			return &p.AudioFiles[i]
		}
	}
	return nil
}

// ReadLegacyRegions accepts the older 126-byte AuRg trailer for import only.
// The editable upstream representation requires a larger trailer to write back.
func (p *ProjectData) ReadLegacyRegions() {
	for _, chunk := range p.Chunks {
		if chunk.Type != "AuRg" || len(chunk.Data) < 76 {
			continue
		}
		d := chunk.Data
		size := int(binary.LittleEndian.Uint16(d[74:76]))
		end := 76 + size
		padded := end + size%2
		if padded+126 != len(d) || (size%2 == 1 && d[end] != 0) {
			continue
		}
		p.AudioRegions = append(p.AudioRegions, AudioRegion{Name: string(d[76:end]), Offset: binary.LittleEndian.Uint32(d[6:10]), Frames: binary.LittleEndian.Uint32(d[22:26]), Color: d[3], chunk: chunk})
	}
	p.AudioPlacements = findAudioPlacements(p.Chunks, p.AudioRegions)
	assignRegionTracks(p.Sequences, p.AudioPlacements, p.Tracks, p.ArrangeTracks)
}

// ImportRows uses the row stored on each placement. Different rows can
// have the same display name or share a channel strip.
func (p *ProjectData) ImportRows() []Track {
	var rows []Track
	byRow := map[int]string{}
	for _, row := range p.ArrangeTracks {
		if row.Output {
			continue
		}
		var track Track
		for _, t := range p.Tracks {
			if t.Name == row.Track {
				track = t
				break
			}
		}
		if track.Kind != "" && track.Kind != TrackKindAudio {
			continue
		}
		if track.Kind == "" {
			track = Track{Kind: TrackKindAudio, Volume: 90 << 24}
		}
		label := track.TrackName
		if label == "" {
			label = track.Name
		}
		if label == "" {
			label = "Audio"
		}
		track.Name = fmt.Sprintf("%d · %s", row.Row, label)
		byRow[row.Row] = track.Name
		rows = append(rows, track)
	}
	for i := range p.AudioPlacements {
		placement := &p.AudioPlacements[i]
		row := int(binary.LittleEndian.Uint16(placement.ref.event.Data[linkRow:]))
		if name, ok := byRow[row]; ok {
			placement.Track = name
		}
	}
	return rows
}

// Read-only AU record and channel identifiers used when translating mixer strips.
func (u AudioUnit) SourceRecord() []byte { return u.chunk.Data }
func (t Track) SourceStrip() uint16      { return t.strip }
