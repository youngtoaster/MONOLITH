import React, { useEffect, useState } from 'react';
import { Check, Copy, Eye, EyeOff, Radio, Users } from 'lucide-react';
import { useDawStore } from '../store/useDawStore';
import { clamp } from '../utils/dawMath';
import type { CollabViewArea } from '../utils/collabProtocol';

function detectViewArea(target: EventTarget | null): CollabViewArea {
  if (!(target instanceof Element)) return 'workspace';
  if (target.closest('[data-testid="tracks-scroll-container"]')) return 'timeline';
  if (target.closest('aside[aria-label="Contextual Track Inspector"]')) return 'inspector';
  if (target.closest('section[aria-label="Multi-Editor Drawer"]')) return 'mixer';
  if (target.closest('header')) return 'topbar';
  return 'workspace';
}

/**
 * In-flow studio multiplayer ribbon mounted directly beneath the TopControlBar.
 * Keeps live collaborator presence, room code, activity, and invite tools visible
 * without ever overlapping timeline clips or bottom mixer channel strips.
 */
export const MultiplayerPresenceBar: React.FC = () => {
  const collabStatus = useDawStore((s) => s.collabStatus);
  const collabRoomCode = useDawStore((s) => s.collabRoomCode);
  const collabInviteUrl = useDawStore((s) => s.collabInviteUrl);
  const collabSelfPeerId = useDawStore((s) => s.collabSelfPeerId);
  const collabPeers = useDawStore((s) => s.collabPeers);
  const collabMultiplayerView = useDawStore((s) => s.collabMultiplayerView);
  const collabLastActivity = useDawStore((s) => s.collabLastActivity);
  const setCollabMultiplayerView = useDawStore((s) => s.setCollabMultiplayerView);
  const setAudioSettingsModalOpen = useDawStore((s) => s.setAudioSettingsModalOpen);
  const showToast = useDawStore((s) => s.showToast);

  const [copied, setCopied] = useState(false);

  if (collabStatus !== 'connected' && collabStatus !== 'reconnecting') {
    return null;
  }

  const handleCopyInvite = async () => {
    if (!collabInviteUrl) return;
    try {
      await navigator.clipboard.writeText(collabInviteUrl);
      setCopied(true);
      showToast('Session invite link copied');
      setTimeout(() => setCopied(false), 1800);
    } catch {
      showToast(`Session code: ${collabRoomCode ?? ''}`);
    }
  };

  return (
    <div
      data-testid="multiplayer-presence-dock"
      className="h-[30px] shrink-0 bg-[#12151A] border-b border-white/[0.08] px-3 flex items-center justify-between gap-3 text-[10.5px] select-none z-20"
    >
      <div className="flex items-center gap-2.5 min-w-0 overflow-hidden">
        <button
          type="button"
          onClick={() => setAudioSettingsModalOpen(true)}
          title="Manage Live Multiplayer Session"
          className="flex items-center gap-1.5 text-[#E8ECF4] hover:text-white transition-colors shrink-0"
        >
          <Radio
            className={`w-3.5 h-3.5 ${
              collabStatus === 'connected' ? 'text-[#45C486]' : 'text-[#E59A3C] animate-pulse'
            }`}
          />
          <span className="font-mono font-semibold text-[10px] tracking-wide">
            {collabRoomCode}
          </span>
        </button>

        <div className="w-px h-3.5 bg-white/[0.08] shrink-0" />

        <div className="flex items-center gap-1.5 min-w-0 overflow-hidden" data-testid="multiplayer-peer-list">
          <Users className="w-3 h-3 text-[#7D8494] shrink-0" />
          {collabPeers.map((peer) => (
            <span
              key={peer.id}
              title={`${peer.name}${peer.id === collabSelfPeerId ? ' (You)' : ''}`}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] bg-white/[0.05] border border-white/[0.07] text-[9.5px] text-[#DCE0EA] shrink-0"
            >
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ backgroundColor: peer.color }}
              />
              <span className="max-w-[96px] truncate">
                {peer.name}
                {peer.id === collabSelfPeerId ? ' (You)' : ''}
              </span>
            </span>
          ))}
        </div>

        {collabLastActivity && (
          <>
            <div className="w-px h-3.5 bg-white/[0.08] shrink-0" />
            <span
              data-testid="multiplayer-last-activity"
              className="text-[10px] text-studio-muted truncate min-w-0"
            >
              <strong className="text-[#69CDDC] font-medium">
                {collabLastActivity.senderName}:
              </strong>{' '}
              {collabLastActivity.label}
            </span>
          </>
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          aria-label="Copy session invite link"
          title="Copy Invite Link"
          onClick={() => void handleCopyInvite()}
          className="h-[22px] px-2 rounded-[4px] bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.07] text-[9.5px] font-medium text-[#DCE0EA] flex items-center gap-1 transition-colors"
        >
          {copied ? (
            <Check className="w-2.5 h-2.5 text-[#45C486]" />
          ) : (
            <Copy className="w-2.5 h-2.5 text-[#38B2C4]" />
          )}
          <span>{copied ? 'Copied' : 'Copy Invite'}</span>
        </button>

        <button
          type="button"
          aria-label={collabMultiplayerView ? 'Hide Live Cursors' : 'Show Live Cursors'}
          title={
            collabMultiplayerView
              ? 'Hide remote live cursors (stay synced)'
              : 'Show remote live cursors'
          }
          onClick={() => setCollabMultiplayerView(!collabMultiplayerView)}
          className={`h-[22px] px-2 rounded-[4px] border text-[9.5px] font-medium flex items-center gap-1 transition-colors ${
            collabMultiplayerView
              ? 'bg-[#45C486]/12 border-[#45C486]/35 text-[#88ECC0] hover:bg-[#45C486]/20'
              : 'bg-white/[0.04] border-white/[0.08] text-studio-muted hover:text-white'
          }`}
        >
          {collabMultiplayerView ? (
            <>
              <Eye className="w-3 h-3" />
              <span>Cursors On</span>
            </>
          ) : (
            <>
              <EyeOff className="w-3 h-3" />
              <span>Cursors Hidden</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
};

export const MultiplayerOverlay: React.FC = () => {
  const collabStatus = useDawStore((s) => s.collabStatus);
  const collabSelfPeerId = useDawStore((s) => s.collabSelfPeerId);
  const collabPeers = useDawStore((s) => s.collabPeers);
  const collabMultiplayerView = useDawStore((s) => s.collabMultiplayerView);
  const sendCollabCursor = useDawStore((s) => s.sendCollabCursor);

  const [viewportSize, setViewportSize] = useState(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1440,
    h: typeof window !== 'undefined' ? window.innerHeight : 900,
  }));

  useEffect(() => {
    const onResize = () => {
      setViewportSize({ w: window.innerWidth, h: window.innerHeight });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Broadcast global cursor telemetry when hovering outside the timeline lanes
  // (ArrangeTimeline broadcasts exact beat & track coordinates when hovering inside the timeline)
  useEffect(() => {
    if (collabStatus !== 'connected') return;
    const onPointerMove = (e: PointerEvent) => {
      const area = detectViewArea(e.target);
      if (area === 'timeline') return;
      sendCollabCursor({
        viewportX: clamp(e.clientX / Math.max(1, window.innerWidth), 0, 1),
        viewportY: clamp(e.clientY / Math.max(1, window.innerHeight), 0, 1),
        viewArea: area,
        timelineBeat: null,
        trackId: null,
        trackRelY: null,
      });
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => window.removeEventListener('pointermove', onPointerMove);
  }, [collabStatus, sendCollabCursor]);

  if (
    (collabStatus !== 'connected' && collabStatus !== 'reconnecting') ||
    !collabMultiplayerView
  ) {
    return null;
  }

  const remoteViewportPeers = collabPeers.filter(
    (p) =>
      p.id !== collabSelfPeerId &&
      p.cursor &&
      p.cursor.viewArea !== 'timeline',
  );

  if (remoteViewportPeers.length === 0) return null;

  return (
    <div
      aria-hidden="true"
      data-testid="multiplayer-cursors-layer"
      className="fixed inset-0 pointer-events-none z-[9950] overflow-hidden"
    >
      {remoteViewportPeers.map((peer) => {
        const c = peer.cursor!;
        const x = clamp(c.viewportX * viewportSize.w, 4, viewportSize.w - 20);
        const y = clamp(c.viewportY * viewportSize.h, 4, viewportSize.h - 20);
        return (
          <div
            key={peer.id}
            data-testid={`remote-viewport-cursor-${peer.id}`}
            style={{
              transform: `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`,
            }}
            className="absolute top-0 left-0 transition-transform duration-75 ease-out will-change-transform"
          >
            <svg
              width="15"
              height="18"
              viewBox="0 0 15 18"
              fill="none"
              className="drop-shadow-[0_2px_6px_rgba(0,0,0,0.85)]"
            >
              <path
                d="M1 1L13.5 9.2L7.2 10.4L4.2 16.5L1 1Z"
                fill={peer.color}
                stroke="#090A0D"
                strokeWidth="1.25"
                strokeLinejoin="round"
              />
            </svg>
            <div
              style={{ backgroundColor: peer.color }}
              className="ml-3 -mt-1 px-1.5 py-0.5 rounded-[4px] text-[9.5px] font-semibold text-[#08090C] shadow-[0_4px_12px_rgba(0,0,0,0.7)] whitespace-nowrap"
            >
              {peer.name}
            </div>
          </div>
        );
      })}
    </div>
  );
};
