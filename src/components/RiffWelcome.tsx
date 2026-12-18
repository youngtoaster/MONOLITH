import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDawStore } from '../store/useDawStore';
import { RiffAvatar } from './RiffAvatar';

const blockingSurface = '.launch-stage, dialog[open], [aria-modal="true"]';

export function RiffWelcome({ blocked, playing }: { blocked: boolean; playing: boolean }) {
  const ready = useDawStore(s => s.bootReady);
  const enabled = useDawStore(s => s.riffEnabled);
  const setEnabled = useDawStore(s => s.setRiffEnabled);
  const editingPlugin = useDawStore(s => s.openPluginWindows.length > 0);
  // Pause only the unanswered choice: a floating pedal/control should own its
  // hit area. An enabled avatar stays in its normal toolbar slot.
  const suspendChoice = enabled === null && editingPlugin;
  const [obstructed, setObstructed] = useState(true);
  useEffect(() => {
    if (!ready || blocked || suspendChoice || enabled === false) return;
    const update = () => setObstructed(!!document.querySelector(blockingSurface));
    update();
    const includesSurface = (node: Node) => node instanceof Element &&
      (node.matches(blockingSurface) || !!node.querySelector(blockingSurface));
    const observer = new MutationObserver(entries => {
      if (entries.some(entry => entry.type === 'attributes' ||
        Array.from(entry.addedNodes).some(includesSurface) ||
        Array.from(entry.removedNodes).some(includesSurface))) update();
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['open', 'aria-modal'] });
    return () => observer.disconnect();
  }, [ready, blocked, enabled, suspendChoice]);
  if (!ready || blocked || suspendChoice || obstructed || enabled === false) return null;
  if (enabled) return <RiffAvatar playing={playing} />;
  // The compact arrange toolbar has its own stacking context; put the
  // non-modal chooser above it without raising the entire transport header.
  return createPortal(
    <section aria-label="Enable the MONOLITH mascot" className="riff-avatar-choice">
      <RiffAvatar preview />
      <div className="min-w-36 flex-1">
        <h2 className="text-sm font-semibold">Want RIFF in your studio?</h2>
        <p className="text-xs text-studio-muted">An animated studio buddy. Change your choice any time in Settings → Appearance.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="rounded border border-studio-line px-3 py-2 text-xs" onClick={() => setEnabled(false)}>Not now</button>
        <button type="button" className="rounded bg-[#9ed8ec] px-3 py-2 text-xs font-semibold text-[#101821]" onClick={() => setEnabled(true)}>Enable RIFF</button>
      </div>
    </section>,
    document.body,
  );
}
