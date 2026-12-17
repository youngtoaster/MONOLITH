interface Note { channel: number; startBeat: number; durationBeats: number; pitch: number; velocity: number }
interface Pattern { name: string; notes: Note[]; length: number }
interface Channel { name: string; sample: string; mixer: number }
interface Placement { lane: number; channel: boolean; id: number; start: number; length: number; offset: number; muted: boolean }
interface Lane { name: string; muted: boolean }
interface Arrangement { name: string; items: Placement[]; lanes: Map<number,Lane> }

function wrapperChunks(bytes: Uint8Array) {
  if (bytes.length < 4) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const marker = view.getUint32(0, true);
  if (marker < 6 || marker > 12) return null;
  const chunks = new Map<number, Uint8Array>();
  for (let pos = 4; pos < bytes.length;) {
    if (bytes.length - pos < 12) return null;
    const id = view.getUint32(pos, true);
    const size = Number(view.getBigUint64(pos + 4, true));
    pos += 12;
    if (size > bytes.length - pos || chunks.has(id)) return null;
    chunks.set(id, bytes.subarray(pos, pos + size));
    pos += size;
  }
  return chunks;
}

function wrapperText(bytes?: Uint8Array) {
  if (!bytes?.length) return '';
  const encoding = bytes[1] === 0 ? 'utf-16le' : 'utf-8';
  return new TextDecoder(encoding).decode(bytes).replace(/\0+$/, '');
}

export function readFlWrapperPlugin(raw: string) {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(raw), char => char.charCodeAt(0));
  } catch {
    return null;
  }
  const chunks = wrapperChunks(bytes);
  const info = chunks?.get(50);
  if (!info || info.length < 4) return null;
  const type = new DataView(info.buffer, info.byteOffset, info.byteLength).getUint32(0, true);
  const state = chunks?.get(53);
  if (type === 7 || type === 8) {
    const guid = chunks?.get(52);
    if (guid?.length !== 16 || !guid.some(Boolean)) return null;
    const uid = Array.from(guid, byte => byte.toString(16).padStart(2, '0')).join('');
    return { format: 'VST3' as const, uid, state };
  }
  if (type === 11 || type === 12) {
    const uid = wrapperText(chunks?.get(58));
    if (!uid) return null;
    const payload = state && state.length > 4 && !state.subarray(0, 4).some(Boolean) ? state.subarray(4) : undefined;
    return { format: 'CLAP' as const, uid, state: payload };
  }
  return null;
}

export type FlPluginIdentity = Pick<NonNullable<ReturnType<typeof readFlWrapperPlugin>>, 'format' | 'uid'>;

export function matchesFlPlugin(plugin: FlPluginIdentity, format: string, uid?: string) {
  // The scanner prints VST3 bytes as uppercase hex. CLAP IDs are case-sensitive.
  return plugin.format === format && plugin.uid === (format === 'VST3' ? uid?.toLowerCase() : uid);
}

export function flWrapperNativeState(plugin: ReturnType<typeof readFlWrapperPlugin>, format: string, uid: string) {
  if (!plugin?.state?.length || !matchesFlPlugin(plugin, format, uid)) return null;
  const payload = plugin.state;
  let encoded = '';
  // Each full block has a multiple of three bytes, so only the last can have padding.
  for (let offset = 0; offset < payload.length; offset += 8190) {
    encoded += btoa(String.fromCharCode(...payload.subarray(offset, offset + 8190)));
  }
  return encoded;
}

export function readFlp(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (at: number) => view.getUint16(at,true);
  const dword = (at: number) => view.getUint32(at,true);
  const ascii = new TextDecoder();
  if (bytes.length < 22 || ascii.decode(bytes.subarray(0,4)) !== 'FLhd' || dword(4) !== 6 ||
      word(8) !== 0 || ascii.decode(bytes.subarray(14,18)) !== 'FLdt') throw Error('Choose an FL Studio song project (.flp).');
  const ppq = word(12), end = 22 + dword(18);
  if (!ppq || end > bytes.length) throw Error('The FL Studio project is incomplete.');
  const patterns = new Map<number,Pattern>(), channels = new Map<number,Channel>();
  const arrangements: Arrangement[] = [];
  let arrangement: Arrangement | undefined, lane: Lane | undefined, channel: Channel | undefined, pattern: Pattern | undefined;
  const mixer: {name:string; slots:{name:string; slot:number; state:Uint8Array}[]}[] = [];
  let mixing=false, mixerName='', pluginName='', pluginLabel='', pluginState=new Uint8Array(0) as Uint8Array;
  let title = '', bpm = 120, numerator = 4, denominator = 4, major = 0, minor = 0;
  const newArrangement = () => {
    const arr: Arrangement = {name:'Arrangement '+(arrangements.length+1),items:[],lanes:new Map()};
    arrangements.push(arr); lane = undefined; return arr;
  };
  for (let cursor=22; cursor<end;) {
    const id = bytes[cursor++];
    let size = id < 64 ? 1 : id < 128 ? 2 : 4;
    if (id >= 192) {
      size = 0;
      for (let shift=0;;shift+=7) {
        if (cursor >= end || shift > 28) throw Error('Invalid FL event length.');
        const part = bytes[cursor++]; size += (part & 127) * 2**shift;
        if (!(part & 128)) break;
      }
    }
    const at = cursor;
    cursor += size;
    if (cursor > end) throw Error('Truncated FL event.');
    const data = bytes.subarray(at,cursor);
    const string = () => new TextDecoder(major >= 12 || data[1] === 0 ? 'utf-16le' : 'windows-1252').decode(data).replace(/\0+$/,'');
    if (id===204) mixerName=string();
    if (id===236) {
      mixing=true;
      mixer.push({name:mixerName || (mixer.length ? 'Insert '+mixer.length : 'Master'),slots:[]});
      mixerName=''; pluginName=''; pluginLabel=''; pluginState=new Uint8Array();
    }
    if (mixing) {
      if(id===201) pluginName=string();
      if(id===203) pluginLabel=string();
      if(id===213) pluginState=data;
      if(id===98) {
        const name = /wrapper/i.test(pluginName) ? wrapperText(wrapperChunks(pluginState)?.get(54)) || pluginLabel || pluginName : pluginName || pluginLabel;
        if(name) mixer[mixer.length-1].slots.push({name,slot:word(at)+1,state:pluginState});
        pluginName=''; pluginLabel=''; pluginState=new Uint8Array();
      }
      continue;
    }
    switch (id) {
      case 199: [major,minor] = ascii.decode(data).split('.').map(v=>parseInt(v,10)); break;
      case 194: title = string(); break;
      case 156: bpm = dword(at)/1000; break;
      case 66: bpm = word(at); break;
      case 17: numerator = bytes[at]; break;
      case 18: denominator = bytes[at]; break;
      case 64: channel = {name:'Channel '+(word(at)+1),sample:'',mixer:0}; channels.set(word(at),channel); break;
      case 192: case 203: if (channel) channel.name = string(); break;
      case 22: if(channel) channel.mixer = bytes[at]; break;
      case 196: if (channel) channel.sample = string(); break;
      case 65: {
        const key = word(at);
        pattern = patterns.get(key) ?? {name:'Pattern '+key,notes:[],length:0};
        patterns.set(key,pattern); break;
      }
      case 193: if(pattern) pattern.name = string(); break;
      case 164: if(pattern) pattern.length = dword(at)/ppq; break;
      case 224:
        if (!pattern || size % 24) throw Error('Unsupported FL piano-roll note layout.');
        for(let n=at;n<cursor;n+=24) pattern.notes.push({channel:word(n+6),startBeat:dword(n)/ppq,
          durationBeats:dword(n+8)/ppq,pitch:word(n+12),velocity:Math.max(1,Math.min(127,bytes[n+21]))});
        break;
      case 99: arrangement = newArrangement(); channel = undefined; break;
      case 241: if(arrangement) arrangement.name = string(); break;
      case 238:
        if(arrangement && size>=13) {
          const index = dword(at);
          lane = {name:'Track '+index, muted:bytes[at+12]===0};
          arrangement.lanes.set(index,lane);
        }
        break;
      case 239: if(lane) lane.name = string(); break;
      case 233: {
        if (!size) break;
        arrangement ??= newArrangement();
        const stride = [32,60,80,88].find(width => size%width===0 &&
          (() => {
            for(let n=at;n<cursor;n+=width) if(word(n+4)!==20480) return false;
            return true;
          })());
        if(!stride) throw Error('Unsupported FL playlist record layout.');
        for(let n=at;n<cursor;n+=stride) {
          const base=word(n+4), index=word(n+6), audio=index<=base;
          const raw=dword(n+24);
          const offset = raw===0xffffffff || raw===0xbf800000 ? 0 :
            !audio || stride===88 ? raw/ppq : view.getFloat32(n+24,true)/500;
          arrangement.items.push({lane:(major>12 || major===12 && minor>=9 ? 500 : 199)-word(n+12),
            channel:audio,id:audio?index:index-base,start:dword(n)/ppq,length:dword(n+8)/ppq,
            offset:Number.isFinite(offset)?Math.max(0,offset):0,muted:!!(word(n+18)&0x2000)});
        }
        break;
      }
    }
  }
  if(!Number.isFinite(bpm) || bpm<=0 || !numerator || !denominator) throw Error('Invalid FL tempo or time signature.');
  return {title,bpm,numerator,denominator,patterns,channels,arrangements,mixer};
}

export function findFlSample(reference: string, files: string[], project: string) {
  const parts = (p: string) => p.replaceAll('\\','/').toLowerCase().split('/').filter(Boolean);
  const wanted = parts(reference);
  if(!wanted.length) return;
  const folder = parts(project).slice(0,-1);
  const relative = folder.concat(wanted).join('/');
  let best = 0, result: string | undefined;
  for(const file of files) {
    const path = parts(file);
    if(path.join('/') === wanted.join('/') || path.join('/') === relative) return file;
    let score = 0;
    while(score < Math.min(path.length,wanted.length) && path.at(-score-1)===wanted.at(-score-1)) score++;
    if(score>best) {best=score; result=file;}
    else if(score===best) result=undefined;
  }
  return result;
}
