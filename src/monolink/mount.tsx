import { createRoot } from 'react-dom/client';
import { MonoLink } from './MonoLink';
import type { NearbyListing } from './nearbyListing';
import type { MonoLinkAdapter } from './contract';

export function mountMonoLink(element: Element, adapter?: MonoLinkAdapter, wordmarkUrl?: string, discovery?: NearbyListing) {
  const root = createRoot(element);
  root.render(<MonoLink adapter={adapter} wordmarkUrl={wordmarkUrl} discovery={discovery} />);
  return () => root.unmount();
}
