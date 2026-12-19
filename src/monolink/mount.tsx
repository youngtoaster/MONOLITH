import { createRoot } from 'react-dom/client';
import { MonoLink } from './MonoLink';
import type { MonoLinkAdapter, StudioDiscoveryAdapter } from './contract';

export function mountMonoLink(element: Element, adapter?: MonoLinkAdapter, wordmarkUrl?: string, nearbyQa?: StudioDiscoveryAdapter) {
  const root = createRoot(element);
  root.render(<MonoLink adapter={adapter} wordmarkUrl={wordmarkUrl} nearbyQa={nearbyQa} />);
  return () => root.unmount();
}
