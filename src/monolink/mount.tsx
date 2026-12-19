import { createRoot } from 'react-dom/client';
import { MonoLink } from './MonoLink';
import type { MonoLinkAdapter } from './contract';

export function mountMonoLink(element: Element, adapter?: MonoLinkAdapter) {
  const root = createRoot(element);
  root.render(<MonoLink adapter={adapter} />);
  return () => root.unmount();
}
