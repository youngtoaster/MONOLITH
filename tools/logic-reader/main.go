// SPDX-License-Identifier: GPL-3.0-or-later
package main
import (
 "encoding/json"
 "fmt"
 "math"
 "os"
 "path/filepath"
 "strings"
 "github.com/loov/logicx"
)
// Logic stores bar one ten 4/4 bars into its absolute tick timeline.
const logicBarOneTick = 38_400
const ticksPerQuarter = 960

type clip struct { Name, Track, Path string; Beat, OffsetSeconds, Seconds, Gain, FadeIn, FadeOut float64; Mute bool }
type strip struct { Name string; FX []logicx.AudioUnit; Volume, Pan float64; Mute, Solo bool }
type session struct { Name string; BPM float64; Meter [2]uint64; Tracks []strip; Clips []clip; Warnings []string }
func read(root string) (*session,error) {
 info,err:=os.Stat(root); if err!=nil{return nil,err}
 var b *logicx.Bundle
 mediaRoot:=root
 if info.IsDir() {
  b,err=logicx.OpenBundle(root)
 } else {
  raw,e:=os.ReadFile(root);if e!=nil{return nil,e}
  if len(raw)>=4 && string(raw[:4])=="PK\x03\x04"{return nil,fmt.Errorf("this project is a ZIP archive; extract the complete .logicx folder and import that folder")}
  p,e:=logicx.ParseProjectData(raw);if e!=nil{return nil,fmt.Errorf("cannot decode this Logic project file: %w; for a package choose Import Logic project folder",e)}
  mediaRoot=filepath.Dir(root)
  metadata:=logicx.Metadata{TimeSignature:[2]uint64{4,4}}
  if data,e:=os.ReadFile(filepath.Join(mediaRoot,"MetaData.plist"));e==nil{if m,e:=logicx.ParseMetadata(data);e==nil{metadata=m}}
  b=&logicx.Bundle{Name:strings.TrimSuffix(info.Name(),filepath.Ext(root)), Alternatives:[]logicx.Alternative{{Metadata:metadata,Project:p}}}
 }
 if err!=nil{return nil,err}
 a:=b.Alternatives[0]; p:=a.Project
 s:=&session{Name:b.Name,BPM:a.Metadata.BPM,Meter:a.Metadata.TimeSignature,Tracks:[]strip{},Clips:[]clip{},Warnings:[]string{}}
 if len(b.Alternatives)>1 {s.Warnings=append(s.Warnings,"Reading project alternative "+a.Name)}
 if len(p.TempoChanges)>0 {s.BPM=p.TempoChanges[0].BPM}
 for _,t:=range p.TempoChanges {if math.Abs(t.BPM-s.BPM)>.001{return nil,fmt.Errorf("variable-tempo placement is not supported for this project")}}
 if s.BPM<=0{return nil,fmt.Errorf("missing project tempo")}
 if len(p.Sequences)>0{s.Warnings=append(s.Warnings,"MIDI sequences and software instruments are omitted")}
 seen:=map[string]bool{}
 for _,t:=range p.Tracks {if t.Kind!=logicx.TrackKindAudio{continue}; if seen[t.Name]{return nil,fmt.Errorf("ambiguous channel strip %q",t.Name)};seen[t.Name]=true
 v:=t.VolumeDB();if math.IsInf(v,0){v=-90}
 s.Tracks=append(s.Tracks,strip{t.Name,t.AudioFX,v,float64(t.Pan)/64,t.Mute,t.Solo})
 }
 // Resolve local media only; never follow an absolute path stored on the originating Mac.
 candidates:=map[string][]string{}
 dirs:=[]string{mediaRoot}
 if info.IsDir(){dirs=append(dirs,filepath.Join(filepath.Dir(root),"Audio Files"),filepath.Join(filepath.Dir(root),"Media"))}
 for _,dir:=range dirs {
 filepath.WalkDir(dir,func(path string,d os.DirEntry,e error)error{if e==nil&&!d.IsDir()&&d.Type().IsRegular(){k:=strings.ToLower(d.Name());candidates[k]=append(candidates[k],path)};return nil})
 }
 for _,v:=range p.AudioPlacements{
 f:=p.RegionFile(v.Region);if f==nil||f.SampleRate==0||!seen[v.Track]{return nil,fmt.Errorf("unresolved audio placement on track %q",v.Track)}
 r:=p.AudioRegions[v.Region]; paths:=candidates[strings.ToLower(f.Name)]
 if len(paths)!=1{return nil,fmt.Errorf("expected one local copy of %q, found %d; include the original Audio Files folder",f.Name,len(paths))}
 if v.Loop!=0{return nil,fmt.Errorf("looped region %q requires rendering or unrolling in Logic",r.Name)}
 beat:=(float64(v.Position)-logicBarOneTick+float64(v.Fraction)/65536)/ticksPerQuarter
 if beat<0{return nil,fmt.Errorf("region before project start: %s",r.Name)}
 s.Clips=append(s.Clips,clip{r.Name,v.Track,paths[0],beat,float64(r.Offset)/float64(f.SampleRate),float64(r.Frames)/float64(f.SampleRate),float64(v.Gain),float64(v.FadeIn)/1000,float64(v.FadeOut)/1000,v.Mute})
 }
 if len(s.Clips)==0{return nil,fmt.Errorf("no supported audio placements in project")}
 return s,nil
}
func main(){if len(os.Args)!=2{os.Exit(2)};s,e:=read(os.Args[1]);if e==nil{e=json.NewEncoder(os.Stdout).Encode(s)};if e!=nil{fmt.Fprintln(os.Stderr,e);os.Exit(1)}}
