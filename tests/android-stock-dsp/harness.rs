pub mod dsp { pub mod plugins; }
pub mod audio { pub mod synth; }
mod plugins {
    pub mod instance {
        use serde::{Serialize,Deserialize};
        use std::sync::Arc;
        // Fail loudly if any stock path touches a desktop vendor plug-in.
        #[derive(Clone,Debug,Serialize,Deserialize)]
        pub struct ExternalPluginSpec { pub uid: String, pub path: String }
        impl ExternalPluginSpec {
            pub fn same_plugin(&self, _: &Self)->bool { panic!("external comparison from stock DSP") }
        }
        pub struct HostedExternalPlugin { pub spec: ExternalPluginSpec }
        impl HostedExternalPlugin {
            pub fn instantiate(_: ExternalPluginSpec,_: f64,_: bool)->Result<Self,String> { panic!("external instantiate from stock DSP") }
            pub fn process_audio_blocking(&self,_:&mut[f32],_:&mut[f32],_:f64)->bool { panic!("external bounce from stock DSP") }
            pub fn process_audio_rt(&self,_:&mut[f32],_:&mut[f32],_:f64) { panic!("external processing from stock DSP") }
        }
        pub fn get_live_slot_instance(_:&str)->Option<Arc<HostedExternalPlugin>> { panic!("external lookup from stock DSP") }
    }
}
#[test]
fn all_31_stock_plugins_render_in_live_and_offline_racks_without_vendor_host() {
    use dsp::plugins::{PluginSlotConfig,ProcessingMode,StockPluginKind::*,TrackDspRack};
    let all = [Gain,SculptEq,LinearEq,GlueComp,MultibandComp,Warmth,DeEsser,HorizonReverb,
        EchocraftDelay,Stereofield,ClampLimiter,VocalTune,PitchShift,Chorus,Tremolo,Bitcrusher,
        SampleDelay,PrismEq,LevelComp,PlatinumRoom,VoiceTransform,TwinDelay,DoubleTrack,
        Pedalboard,BpmCounter,NoiseGate,VoxLevel,Distortion,Overdrive,AirExciter,ClickSynth];
    assert_eq!(all.len(),31);
    let input:Vec<f32>=(0..24000).map(|i| 0.45 * (i as f32 * 0.071).sin()).collect();
    for kind in all {
        let cfg=PluginSlotConfig { id:"stock-android".into(), kind:kind.clone(), mode:ProcessingMode::Stereo,
            bypass:false, sidechain_track_index:None, eq_bands:vec![], external:None,
            params:serde_json::from_value(serde_json::json!({"gainDb": 6.0,"mixPct":40.0,
                "thresholdDb":-18.0,"driveDb":12.0})).unwrap() };
        let mut render=vec![];
        for offline in [false,true] {
            let mut rack=if offline {TrackDspRack::new_offline(48000.0)} else {TrackDspRack::new(48000.0)};
            rack.sync_from_configs(std::slice::from_ref(&cfg),120.0);
            let mut l=input.clone();let mut r=input.clone();
            for (i,(l,r)) in l.chunks_mut(256).zip(r.chunks_mut(256)).enumerate() {
                rack.process_block(l,r,Some(((i*256) as f64,24000.0)),&[]);
            }
            assert!(l.iter().chain(&r).all(|s|s.is_finite()), "{kind:?} returned non-finite PCM");
            assert!(l.iter().chain(&r).any(|s| s.abs()>0.005), "{kind:?} returned silence");
            render.push((l,r));
        }
        assert_eq!(render[0],render[1],"{kind:?}: live and offline PCM differ");
    }
}
