// SPDX-License-Identifier: GPL-3.0-or-later
package logicx

import "encoding/binary"

// RegionFile joins the decoded region and audio-bin record by Logic's file ID.
func (p *ProjectData) RegionFile(index int) *AudioFile {
 if index < 0 || index >= len(p.AudioRegions) { return nil }
 key := binary.LittleEndian.Uint32(p.AudioRegions[index].chunk.Header[audioRegionFile:])
 for i := range p.AudioFiles {
  if binary.LittleEndian.Uint32(p.AudioFiles[i].chunk.Header[audioRegionFile:]) == key { return &p.AudioFiles[i] }
 }
 return nil
}
