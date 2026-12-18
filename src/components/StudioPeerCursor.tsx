import { useEffect, useState, type CSSProperties } from 'react';
import type { CollabPeer } from '../utils/collabProtocol';
import { cursorSafeColor, cursorSafeName, REMOTE_CURSOR_CLOCK_MS } from '../utils/peerCursorPresence';
import './studio-peer-cursor.css';

export function useRemoteCursorClock(running: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const tick = () => setNow(Date.now());
    // Do not synchronously update state inside an effect (or leave the old
    // idle timestamp in place until the first 400ms interval).
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, REMOTE_CURSOR_CLOCK_MS);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [running]);
  return Math.max(now, Date.now());
}

interface StudioPeerCursorProps {
  peer: CollabPeer;
  x: number;
  y: number;
  variant: 'viewport' | 'timeline';
  flipX?: boolean;
  flipY?: boolean;
  bar?: number;
}

export function StudioPeerCursor({ peer, x, y, variant, flipX, flipY, bar }: StudioPeerCursorProps) {
  return (
    <div
      aria-hidden="true"
      data-testid={`remote-${variant}-cursor-${peer.id}`}
      data-flip-x={flipX || undefined}
      data-flip-y={flipY || undefined}
      className="studio-peer-cursor"
      style={{
        '--peer-ink': cursorSafeColor(peer.color),
        transform: `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`,
      } as CSSProperties}
    >
      <svg width="15" height="18" viewBox="0 0 15 18" fill="none" focusable="false">
        <path d="M1 1L13.5 9.2L7.2 10.4L4.2 16.5L1 1Z" fill="var(--peer-ink)"
          stroke="#090A0D" strokeWidth="1.25" strokeLinejoin="round" />
      </svg>
      <span className="studio-peer-cursor-name">
        <bdi>{cursorSafeName(peer.name)}</bdi>
        {bar !== undefined && <small>B{bar}</small>}
      </span>
    </div>
  );
}
