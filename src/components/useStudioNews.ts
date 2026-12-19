import { useCallback, useEffect, useRef, useState } from 'react';
import welcome from '../../ANNOUNCEMENTS.md?raw';
import changelog from '../../CHANGELOG.md?raw';
import { api, parsePosts, parseReleases, parseReports } from '../utils/studioNews';

const bundled = {
  posts: parsePosts(welcome),
  releases: parsePosts(changelog).slice(0, 5).map(p => ({ tag: 'v' + p.title, body: p.body, date: '' })),
  reports: parseReports([]),
};

async function read(path: string, signal: AbortSignal, markdown = false) {
  const response = await fetch(api + path, {
    signal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    headers: { Accept: markdown ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' },
  });
  if (!response.ok) throw new Error('GitHub ' + response.status);
  return markdown ? response.text() : response.json();
}

const sources = {
  posts: async (signal: AbortSignal) => {
    const posts = parsePosts(await read('/contents/ANNOUNCEMENTS.md?ref=main', signal, true));
    if (!posts.length) throw new Error('No valid posts');
    return posts;
  },
  releases: async (signal: AbortSignal) => {
    const releases = parseReleases(await read('/releases?per_page=10', signal));
    if (!releases.length) throw new Error('No published releases');
    return releases;
  },
  reports: async (signal: AbortSignal) =>
    parseReports(await read('/issues?state=open&sort=updated&per_page=100', signal)),
};

type Feed = keyof typeof sources;
type Snapshot = { data: typeof bundled; checked: Partial<Record<Feed, number>> };
const cacheKey = 'monolith.news.v1';
const feeds = Object.keys(sources) as Feed[];

function initial(): Snapshot {
  try {
    const saved = JSON.parse(localStorage.getItem(cacheKey) ?? 'null');
    if (saved?.checked && feeds.every(key => Array.isArray(saved.data?.[key]))) return saved;
  } catch { /* Storage may be disabled. */ }
  return { data: bundled, checked: {} };
}

// Only poll while the board is on screen. 30 post checks + 20 other reads per hour.
export function useStudioNews() {
  const [snapshot, setSnapshot] = useState(initial);
  const latest = useRef(snapshot);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<Feed[]>([]);
  const active = useRef<AbortController | null>(null);
  const attempts = useRef({ ...snapshot.checked });
  const refresh = useCallback(async (force = false) => {
    if (document.hidden || active.current) return;
    const now = Date.now();
    const due = feeds.filter(key => force || now - (attempts.current[key] ?? 0) >=
      (key === 'posts' ? 120000 : 360000));
    if (!due.length) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    await Promise.all(due.map(async key => {
      attempts.current[key] = now;
      try {
        const data = await sources[key](controller.signal);
        if (active.current !== controller) return;
        const prev = latest.current;
        const next = {
          data: { ...prev.data, [key]: data },
          checked: { ...prev.checked, [key]: Date.now() },
        };
        latest.current = next;
        setSnapshot(next);
        setFailed(old => old.filter(k => k !== key));
        try { localStorage.setItem(cacheKey, JSON.stringify(next)); } catch { /* In-memory only. */ }
      } catch {
        if (active.current === controller) setFailed(old => old.includes(key) ? old : [...old, key]);
      }
    }));
    clearTimeout(timeout);
    if (active.current === controller) {
      active.current = null;
      setPending(false);
    }
  }, []);
  useEffect(() => {
    const check = () => void refresh();
    const reconnect = () => void refresh(true);
    // Defer until after React's development mount probe.
    const start = window.setTimeout(check, 0);
    const timer = window.setInterval(check, 15000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', reconnect);
    return () => {
      clearTimeout(start);
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('online', reconnect);
      active.current?.abort();
      active.current = null;
    };
  }, [refresh]);
  return { ...snapshot, pending, failed, refresh };
}
