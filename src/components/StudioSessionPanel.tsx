import { StudioWavShare } from './StudioWavShare';
import { STUDIO_BROWSER_HOST_ENABLED, STUDIO_WAV_ENABLED } from '../utils/features';
import { isTauri } from '@tauri-apps/api/core';
import { useRef, useState, type FormEvent } from 'react';
import { Clipboard, Eye, Link2, LogOut, Radio, Users, Plus } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';
import { useDiscordStudioPreference } from '../engine/discordStudioPresence';
import { offerDiscordSocialJoin, stopDiscordSocialJoinShare, toggleDiscordSocialStudio, useDiscordSocialStudio } from '../engine/discordSocialStudio';
import './studio-session-panel.css';

const capacity = 6;
const copyHelp = 'Clipboard unavailable. Select the text and copy it manually.';

function studioSessionMessage(error: string): string {
  if (STUDIO_BROWSER_HOST_ENABLED && error === 'Enter the correct Studio host key to start a session.')
    return error;
  if (/full|capacity|already has (?:six|6)|too many (?:participants|members)/i.test(error))
    return 'This studio is full. Ask the host to tell you when a spot opens.';
  if (/configured Studio server/i.test(error))
    return 'This invite doesn’t match this Studio server. Ask the host which build to use.';
  if (/expired|not found|no longer exist|invalid invite|404|410/i.test(error))
    return 'This invite has expired or is no longer valid. Ask the host for a new invite.';
  if (/too many (?:requests|attempts)|retry.?after|rate.?limit|429|back.?off/i.test(error))
    return 'Too many attempts. Wait a moment, then try again.';
  if (/incompatib|version|update.*monolith/i.test(error))
    return 'This studio needs a different version of MONOLITH. Ask the host which version to install.';
  if (/unsaved|save.*project|dirty/i.test(error))
    return 'Save your current project before joining another studio.';
  if (/valid.*(?:code|link)|(?:code|link).*valid|invalid.*code/i.test(error))
    return 'Check the studio invite link or code, then try again.';
  if (/disabled|unavailable|503|offline|fetch|network|timed? out|timeout/i.test(error))
    return 'The studio service is unavailable. Check your connection and try again.';
  return 'Could not connect to the studio. Try again or ask the host for a new invite.';
}

export function readStudioInviteFragment(fragment: string): string {
  if (!fragment.startsWith('#')) return '';
  const params = new URLSearchParams(fragment.slice(1));
  const values = params.getAll('session');
  if (values.length !== 1) return '';
  const value = values[0].trim();
  return value.length <= 2048 ? value : '';
}

export function StudioSessionPanel({ initialInvite }: { initialInvite?: string }) {
  const [fragmentInvite] = useState(() => initialInvite ??
    (typeof window === 'undefined' ? '' : readStudioInviteFragment(window.location.hash)));
  const status = useDawStore(s => s.collabStatus);
  const discordSocial = useDiscordSocialStudio();
  const discordSupported = useDiscordStudioPreference(s => s.supported);
  const discordEnabled = useDiscordStudioPreference(s => s.enabled);
  const discordFailed = useDiscordStudioPreference(s => s.failed);
  const setDiscordEnabled = useDiscordStudioPreference(s => s.setEnabled);
  const roomCode = useDawStore(s => s.collabRoomCode);
  const inviteUrl = useDawStore(s => s.collabInviteUrl);
  const selfId = useDawStore(s => s.collabSelfPeerId);
  const displayName = useDawStore(s => s.collabDisplayName);
  const peers = useDawStore(s => s.collabPeers);
  const showCursors = useDawStore(s => s.collabMultiplayerView);
  const error = useDawStore(s => s.collabError);
  const setDisplayName = useDawStore(s => s.setCollabDisplayName);
  const setShowCursors = useDawStore(s => s.setCollabMultiplayerView);
  const createSession = useDawStore(s => s.createMultiplayerSession);
  const joinSession = useDawStore(s => s.joinMultiplayerSession);
  const leaveSession = useDawStore(s => s.leaveMultiplayerSession);
  const peerWavOffer = useDawStore(s => s.collabWavOffer);
  const directWavPeers = useDawStore(s => s.collabWavPeers);
  const wavProgress = useDawStore(s => s.collabWavProgress);
  const offerWav = useDawStore(s => s.offerCollabWav);
  const answerWav = useDawStore(s => s.answerCollabWav);
  const cancelWav = useDawStore(s => s.cancelCollabWav);
  const dismissWav = useDawStore(s => s.dismissCollabWav);
  const selectedAudio = useDawStore(s => s.regions?.find(r => r.id === s.selectedRegionId && r.kind === 'audio'));
  const [wavRecipient, setWavRecipient] = useState('');
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [inviteDraft, setInviteDraft] = useState<string | null>(null);
  const [action, setAction] = useState<'create' | 'join' | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [copyResult, setCopyResult] = useState<{ value: string; text: string } | null>(null);
  const actionLock = useRef(false);
  const hostKeyField = useRef<HTMLInputElement>(null);
  const name = nameDraft ?? displayName;
  const invite = inviteDraft ?? (initialInvite ?? fragmentInvite);
  const active = status === 'connected' || status === 'reconnecting';
  const busy = action !== null || status === 'connecting';
  const sortedPeers = [...peers].sort((a, b) => Number(b.isHost === true) - Number(a.isHost === true));
  const slots = Array.from({ length: capacity }, (_, index) => sortedPeers[index]);
  const occupied = slots.filter(Boolean).length;
  const errorText = error || localError;
  const waveEnabled = STUDIO_WAV_ENABLED && typeof window !== 'undefined' && isTauri() && active;
  const wavHost = peers.some(p => p.id === selfId && p.isHost);
  const recipients = peers.filter(p => p.id !== selfId && p.assetProtocol === 2);
  const recipient = recipients.find(p => p.id === wavRecipient) ?? recipients[0];
  const canOfferWav = !!recipient && !!directWavPeers?.includes(recipient.id);
  const from = peers.find(p => p.id === peerWavOffer?.ref.peerId);
  const visibleCopy = copyResult && (copyResult.value === inviteUrl || copyResult.value === roomCode);

  function commitName() {
    if (nameDraft === null) return;
    setDisplayName(name);
    setNameDraft(null);
  }

  async function connect(kind: 'create' | 'join') {
    if (actionLock.current || busy || active || (kind === 'join' && !invite.trim())) return;
    actionLock.current = true;
    setLocalError(null);
    setCopyResult(null);
    setAction(kind);
    try {
      if (kind === 'join') {
        await joinSession(invite.trim(), name);
      } else {
        if (STUDIO_BROWSER_HOST_ENABLED && hostKeyField.current?.value) {
          const hostKey = hostKeyField.current.value;
          // Read on explicit Create only. Never put this key in React/store state,
          // the invite, browser storage, or a guest connection.
          hostKeyField.current.value = '';
          await createSession(name, hostKey);
        } else {
          await createSession(name);
        }
      }
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : 'Connection failed');
    } finally {
      actionLock.current = false;
      setAction(null);
    }
  }

  function submitInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void connect('join');
  }

  async function copy(value: string, kind: 'link' | 'code', field: HTMLInputElement | null) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyResult({ value, text: kind === 'link' ? 'Invite link copied.' : 'Session code copied.' });
    } catch {
      field?.focus();
      field?.select();
      setCopyResult({ value, text: copyHelp });
    }
  }

  const linkField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);

  return (
    <section className="studio-session" aria-label="Studio Session" data-testid="invite-session-section">
      <header className="studio-session-header">
        <div className="studio-session-title">
          <span aria-hidden="true" className="studio-session-emblem"><Users size={18} /></span>
          <div><div className="studio-session-kicker">Live collaboration</div><h2>Studio Session</h2></div>
        </div>
        <span data-testid="collab-status-badge" className="studio-session-status" data-status={status} role="status">
          <Radio aria-hidden="true" size={13} />
          {status === 'connected' ? 'Live' : status === 'reconnecting' ? 'Reconnecting…' : busy ? 'Connecting…' : 'Not connected'}
        </span>
      </header>
      <p className="studio-session-summary">Make music together in one studio. Up to six people can see named cursors and project edits as they happen.</p>
      {errorText && <p role="alert" className="studio-session-error">{studioSessionMessage(errorText)}</p>}

      {discordSocial.supported && (
        <section className="studio-session-card" aria-label="Native Discord Studio">
          <label className="studio-session-toggle">
            <input type="checkbox" checked={discordSocial.status === 'waiting' || discordSocial.status === 'ready'}
              onChange={event => toggleDiscordSocialStudio(event.target.checked)} />
            Connect Discord for this app run
          </label>
          <p>Discord shows your hosting status and seat count, not project or participant names. Guests still confirm before joining.</p>
          {discordSocial.status === 'waiting' && <p role="status">Waiting for Discord authorization…</p>}
          {discordSocial.status === 'failed' && <p role="status">Discord couldn’t connect. Check Discord and try again, or use the regular invite link.</p>}
          {discordSocial.status === 'ready' && <p role="status">Discord connected.</p>}
          {discordSocial.inviteFailed && <p role="status">Discord didn’t publish the Join button. Try again or share the regular link.</p>}
          {discordSocial.status === 'ready' && status === 'connected' && !!roomCode && wavHost && occupied < capacity && (
            <>
              <p>The one-time Join button may be visible to Discord friends who can see your activity. To invite someone privately, copy the regular invite link instead.</p>
              <button type="button" className="studio-session-primary"
                onClick={() => discordSocial.sharing || discordSocial.busy ? stopDiscordSocialJoinShare() : void offerDiscordSocialJoin()}>
                {discordSocial.busy ? 'Cancel pending Discord invite' : discordSocial.sharing ? 'Stop showing Join in Discord' : 'Show Join in Discord'}
              </button>
            </>
          )}
        </section>
      )}

      {!discordSocial.supported && discordSupported && (
        <section className="studio-session-card" aria-label="Discord Rich Presence">
          <label className="studio-session-toggle">
            <input type="checkbox" checked={discordEnabled} onChange={event => setDiscordEnabled(event.target.checked)} />
            Show hosted sessions on my Discord profile
          </label>
          <p>For this app run only. Discord shows that you’re hosting and how many spots are filled, not the project, participants, or a join link.</p>
          {discordFailed && <p role="status">MONOLITH turned this setting off after a Discord connection error. If Discord still shows the activity, restart Discord.</p>}
        </section>
      )}

      <label className="studio-session-field">
        <span>Your name in the studio</span>
        <input data-testid="collab-display-name-input" type="text" maxLength={28} autoComplete="nickname"
          value={name} onChange={e => setNameDraft(e.target.value)} onBlur={commitName} disabled={busy}
          placeholder="Producer" />
      </label>

      {!active ? (
        <div className="studio-session-options" aria-busy={busy}>
          <section className="studio-session-card">
            <h3>Start a studio</h3>
            <p>Share an invite to work on the project you have open.</p>
            {STUDIO_BROWSER_HOST_ENABLED && (
              <label className="studio-session-field">
                <span>Studio host key</span>
                <input ref={hostKeyField} type="password" autoComplete="off" spellCheck={false}
                  maxLength={256} disabled={busy} placeholder="Ask the host operator if required" />
              </label>
            )}
            <button type="button" data-testid="create-session-btn" className="studio-session-primary"
              disabled={busy} onClick={() => void connect('create')}>
              <Plus aria-hidden="true" size={15} />{action === 'create' ? 'Starting…' : 'Create session'}
            </button>
          </section>
          <form onSubmit={submitInvite} className="studio-session-card">
            <h3>Join a studio</h3>
            <label className="studio-session-field">
              <span>Invite link or code</span>
              <input data-testid="join-session-input" autoComplete="off" spellCheck={false}
                value={invite} onChange={e => { setInviteDraft(e.target.value); setLocalError(null); }}
                disabled={busy} maxLength={2048} placeholder="Paste an invite" />
            </label>
            <button type="submit" data-testid="join-session-btn" disabled={busy || !invite.trim()}>
              <Link2 aria-hidden="true" size={14} />{action === 'join' ? 'Joining…' : 'Join session'}
            </button>
          </form>
        </div>
      ) : (
        <>
          {status === 'reconnecting' && <p className="studio-session-notice">Connection interrupted. MONOLITH is trying to reconnect.</p>}
          {(inviteUrl || roomCode) && (
            <section className="studio-session-card" aria-label="Share your studio">
              <h3>Invite collaborators</h3>
              <p>{occupied === capacity ? 'All six spots are filled.' : 'Share this only with people you want in the session.'}</p>
              {inviteUrl && (
                <div className="studio-session-copy-row">
                  <label className="studio-session-field">
                    <span>Invite link</span>
                    <input ref={linkField} readOnly type="text" data-testid="collab-invite-link"
                      aria-label="Session Invite Link" value={inviteUrl} onFocus={e => e.currentTarget.select()} />
                  </label>
                  <button type="button" data-testid="copy-invite-link-btn" className="studio-session-primary"
                    onClick={() => void copy(inviteUrl, 'link', linkField.current)}>
                    <Clipboard aria-hidden="true" size={14} />Copy invite link
                  </button>
                  <small>Paste the link in a private Discord message or share it directly.</small>
                </div>
              )}
              {roomCode && (
                <div className="studio-session-copy-row">
                  <label className="studio-session-field">
                    <span>Session code</span>
                    <input ref={codeField} readOnly value={roomCode} data-testid="collab-room-code"
                      onFocus={e => e.currentTarget.select()} />
                  </label>
                  <button type="button" data-testid="copy-session-code-btn"
                    onClick={() => void copy(roomCode, 'code', codeField.current)}>
                    <Clipboard aria-hidden="true" size={14} />Copy code
                  </button>
                </div>
              )}
              <p role="status" className="studio-session-copy-result">{visibleCopy ? copyResult?.text : ''}</p>
            </section>
          )}
          <section className="studio-session-card" aria-label="Studio members">
            <div className="studio-session-roster-head"><h3>In the studio</h3><span>{occupied} of {capacity} spots filled</span></div>
            <ul className="studio-session-roster" aria-label="Six studio spots">
              {slots.map((peer, index) => peer ? (
                <li key={peer.id} className="studio-session-person">
                  <span className="studio-session-person-dot" aria-hidden="true" style={{ backgroundColor: peer.color }} />
                  <span className="studio-session-person-name" title={peer.name}>{peer.name}</span>
                  {peer.id === selfId && <small>You</small>}
                  {peer.isHost && <small>Host</small>}
                </li>
              ) : (
                <li key={`empty-${index}`} className="studio-session-person studio-session-empty">
                  <span className="studio-session-person-dot" aria-hidden="true" />Open spot
                </li>
              ))}
            </ul>
            <label className="studio-session-toggle">
              <input data-testid="multiplayer-view-toggle" type="checkbox" checked={showCursors}
                onChange={e => setShowCursors(e.target.checked)} />
              <Eye aria-hidden="true" size={15} />Show collaborator cursors
            </label>
          </section>
          {waveEnabled && wavHost && selectedAudio && recipients.length > 1 && (
            <label className="studio-session-field">
              <span>Share WAV with</span>
              <select value={recipient?.id ?? ''} onChange={event => setWavRecipient(event.target.value)}>
                {recipients.map(peer => <option key={peer.id} value={peer.id}>{peer.name}</option>)}
              </select>
            </label>
          )}
          {waveEnabled && wavHost && recipient && selectedAudio && !canOfferWav &&
            <p role="status">Connecting the audio-sharing link…</p>}
          {waveEnabled && <StudioWavShare
            enabled
            role={wavHost ? 'host' : 'guest'}
            selected={wavHost && recipient && canOfferWav && selectedAudio && status === 'connected' ? {
              label: selectedAudio.name,
              recipientName: recipient.name,
              offer: () => {
                void offerWav(recipient.id, selectedAudio.id).then(ok => {
                  if (!ok) setLocalError('Select the single managed audio clip you started this studio with.');
                });
              },
            } : undefined}
            incoming={from && peerWavOffer?.phase === 'offered' ? {
              senderName: from.name,
              clipName: peerWavOffer.clipName,
              byteLength: peerWavOffer.descriptor.byteLength,
              accept: () => {
                if (!answerWav(peerWavOffer.ref, 'accept')) setLocalError('Wait for the direct audio link, then try accepting again.');
              },
              decline: () => { answerWav(peerWavOffer.ref, 'decline'); },
            } : undefined}
            transfer={wavProgress ? { ...wavProgress, cancel: cancelWav, dismiss: dismissWav } : undefined}
          />}
          <button type="button" data-testid="leave-session-btn" className="studio-session-leave"
            onClick={() => {
              setCopyResult(null);
              setLocalError(null);
              setInviteDraft(roomCode ?? inviteUrl ?? '');
              leaveSession();
            }}><LogOut aria-hidden="true" size={15} />Leave session</button>
        </>
      )}
    </section>
  );
}
