import { useEffect, useId, useState } from 'react';
import './riff-avatar.css';

const replies = [
  'Let’s make some noise!',
  'That groove has good taste.',
  'One more take? Said every producer, ever.',
  'The mix and I are both glowing.',
  'Keep the weird take. Trust me.',
] as const;

type RiffAvatarProps = { playing?: boolean; preview?: boolean };

export function RiffAvatar({ playing = false, preview = false }: RiffAvatarProps) {
  const id = useId().replace(/[^\w-]/g, '');
  const [turn, setTurn] = useState(0);
  const [talking, setTalking] = useState(false);
  const [replyAnchor, setReplyAnchor] = useState({ top: 0, left: 0 });
  const reply = replies[(turn + replies.length - 1) % replies.length];

  useEffect(() => {
    if (!talking) return;
    const timeout = window.setTimeout(() => setTalking(false), 3400);
    return () => window.clearTimeout(timeout);
  }, [talking, turn]);

  return (
    <span className="riff-avatar" data-preview={preview} data-playing={playing} data-talking={talking}>
      <button
        type="button"
        className="riff-avatar-button"
        aria-label="Say hi to RIFF"
        title="Say hi to RIFF"
        onClick={event => {
          const box = event.currentTarget.getBoundingClientRect();
          setReplyAnchor({ top: box.bottom + 5, left: Math.min(box.left, window.innerWidth - 236) });
          setTurn(value => value + 1);
          setTalking(true);
        }}
      >
        <svg viewBox="0 0 112 112" aria-hidden="true" focusable="false" className="riff-avatar-art">
          <defs>
            <linearGradient id={`${id}-metal`} x1="0" y1="0" x2="1" y2="1">
              <stop stopColor="#252040" />
              <stop offset=".24" stopColor="#80f5ff" />
              <stop offset=".39" stopColor="#6470c3" />
              <stop offset=".53" stopColor="#f7a1f0" />
              <stop offset=".64" stopColor="#f8e596" />
              <stop offset=".78" stopColor="#72ead6" />
              <stop offset="1" stopColor="#373170" />
            </linearGradient>
            <linearGradient id={`${id}-hood`} x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="#333247" />
              <stop offset=".55" stopColor="#161a28" />
              <stop offset="1" stopColor="#090b13" />
            </linearGradient>
            <radialGradient id={`${id}-glass`} cx=".43" cy=".28" r=".72">
              <stop stopColor="#243544" />
              <stop offset=".48" stopColor="#101725" />
              <stop offset="1" stopColor="#080813" />
            </radialGradient>
          </defs>
          <ellipse className="riff-avatar-shadow" cx="56" cy="101" rx="32" ry="4" fill="#04080d" opacity=".55" />
          <g className="riff-avatar-figure">
            <path d="M14 100c0-8 6-17 17-21l8-5 35 1 8 4c10 5 16 11 16 21-21 6-62 7-84 0Z"
              fill={`url(#${id}-hood)`} stroke="#596172" strokeWidth="1.4" />
            <path d="M15 98q4-14 17-17l7 11m58 6q-4-14-18-17l-7 11M50 99l6-6 6 6"
              fill="none" stroke="#62d4e5" strokeOpacity=".42" strokeWidth="1.4" strokeLinecap="round" />
            <path d="M34 79q3-12 22-11 20 0 22 11L66 89l-10 6-10-6Z" fill="#1c2131" stroke="#565775" strokeWidth="1.8" />
            <path d="M45 88l-2 9m24-9 2 9" fill="none" stroke="#a6b4cf" strokeWidth="1.6" strokeLinecap="round" />
            <path d="M80 96v-5l3 3 3-3v5" fill="none" stroke="#8cf1ff" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
            <g className="riff-avatar-head">
              <path d="M17 54V41a39 39 0 0 1 78 0v13" fill="none" stroke="#060913" strokeWidth="9" strokeLinecap="round" />
              <path d="M16 45v-5a40 40 0 0 1 80 0v5" fill="none" stroke="#6a628d" strokeWidth="2.5" strokeLinecap="round" />
              <path d="M25 23a37 37 0 0 1 18-12m26 0a37 37 0 0 1 17 12" fill="none" stroke="#97edff" strokeWidth="2" strokeLinecap="round" />
              <circle cx="56" cy="52" r="34" fill={`url(#${id}-metal)`} stroke="#1e2237" strokeWidth="2" />
              <g className="riff-avatar-foil">
                <path d="m56 52-24-22a32.6 32.6 0 0 1 17-10Zm0 0 19-27a33 33 0 0 1 11 13Zm0 0 19 27a33 33 0 0 1-16 5Zm0 0-31 8a33 33 0 0 1 0-15Z"
                  fill="#e8fcff" opacity=".39" />
                <path d="m56 52 16-29a32 32 0 0 1 4 3Zm0 0 30 11a34 34 0 0 1-3 6Zm0 0-25 20a33 33 0 0 1-3-4Z"
                  fill="#fff0b6" opacity=".8" />
              </g>
              <g fill="none" stroke="#f3f7ff" strokeWidth=".65" opacity=".46">
                {[24, 27, 30, 32].map(radius => <circle key={radius} cx="56" cy="52" r={radius} />)}
              </g>
              <circle cx="56" cy="52" r="20" fill={`url(#${id}-glass)`} stroke="#d5e0ff" strokeWidth="1.45" />
              <path d="M42 43q4-5 9-6m10 0 4 2" fill="none" stroke="#e9faff" opacity=".22" strokeWidth="1.8" strokeLinecap="round" />
              <g className="riff-avatar-eyes" fill="none" stroke="#69fbff" strokeWidth="4.3" strokeLinecap="round">
                <path d="M49 48v5m14-5v5" />
              </g>
              <path className="riff-avatar-wink" d="M49 48v5m16-5-4 2.5 4 2.5" fill="none"
                stroke="#acffff" strokeWidth="3.7" strokeLinecap="round" strokeLinejoin="round" />
              <path className="riff-avatar-smile" d="M50 58q6 5 12 0" fill="none" stroke="#69fbff" strokeWidth="2.1" strokeLinecap="round" />
              <path className="riff-avatar-grin" d="M49 57q7 4 14 0-7 13-14 0Z" fill="#92fdff" />
              <path d="M12 44q3-4 12 0v19q-8 5-12-1Z" fill="#131a29" stroke="#6b6c94" strokeWidth="1.7" />
              <path d="M100 44q-3-4-12 0v19q8 5 12-1Z" fill="#131a29" stroke="#6b6c94" strokeWidth="1.7" />
              <path d="M14 48v10m84-10v10" fill="none" stroke="#65f2fc" strokeWidth="2.9" strokeLinecap="round" />
            </g>
          </g>
          <g className="riff-avatar-spark" fill="none" stroke="#acffff" strokeWidth="1.8" strokeLinecap="round">
            <path d="M9 25v9m-4.5-4.5h9M101 16v10m-5-5h10" />
          </g>
          <g className="riff-avatar-notes" fill="#e7adff" stroke="#e7adff" strokeWidth="1.4" strokeLinecap="round">
            <path d="M104 35v-8l4 1.5m-98 38v-6l3 1" fill="none" />
            <ellipse cx="102" cy="35" rx="2" ry="1.4" /><ellipse cx="8.5" cy="66" rx="1.6" ry="1.1" />
          </g>
        </svg>
      </button>
      <span className="riff-avatar-announcement" role="status" style={preview ? undefined : replyAnchor}>
        {talking ? <span className="riff-avatar-reply">{reply}</span> : null}
      </span>
    </span>
  );
}
