import { useCallback, useLayoutEffect, useRef, useState } from 'react';

const WORKSPACE_URL = 'about:blank#monolith-editor-workspace';

export function useDetachedWorkspace(onFailure: () => void) {
  const [container] = useState(() => {
    const element = document.createElement('div');
    element.style.display = 'contents';
    element.tabIndex = -1;
    element.dataset.editorPortal = '';
    return element;
  });
  const [detachedWindow, setDetachedWindow] = useState<Window | null>(null);
  const [opening, setOpening] = useState(false);
  const dock = useRef<HTMLDivElement>(null);
  const popup = useRef<Window | null>(null);
  const cleanup = useRef<(() => void) | null>(null);

  const redock = useCallback(() => {
    cleanup.current?.();
    cleanup.current = null;
    container.dispatchEvent(new Event('monolith-workspace-blur'));
    dock.current?.appendChild(container);
    const child = popup.current;
    popup.current = null;
    child?.close();
    setDetachedWindow(null);
    setOpening(false);
  }, [container]);

  useLayoutEffect(() => {
    dock.current?.appendChild(container);
    return () => {
      cleanup.current?.();
      popup.current?.close();
      popup.current = null;
      cleanup.current = null;
      container.remove();
    };
  }, [container]);

  const detach = () => {
    if (popup.current) return;
    const child = window.open(WORKSPACE_URL, '_blank', 'popup=yes,width=1100,height=690,resizable=yes');
    if (!child) { onFailure(); return; }
    popup.current = child;
    setOpening(true);
    const started = performance.now();
    let observer: MutationObserver | undefined;
    let timer = 0;
    let popupMounted = false;
    const closeWithMain = () => redock();
    const closed = () => redock();
    const blur = () => container.dispatchEvent(new Event('monolith-workspace-blur'));
    cleanup.current = () => {
      window.clearInterval(timer);
      window.removeEventListener('pagehide', closeWithMain);
      try {
        child.removeEventListener('pagehide', closed);
        child.removeEventListener('blur', blur);
      } catch { /* A manually navigated browser popup is already separated. */ }
      observer?.disconnect();
    };
    window.addEventListener('pagehide', closeWithMain);
    const probe = () => {
      try {
        if (child.closed || (popupMounted && child.location.href !== WORKSPACE_URL)) {
          redock();
          return;
        }
        if (popupMounted) return;
        if (child.location.href !== WORKSPACE_URL || child.document.readyState === 'loading') {
          if (performance.now() - started > 1800) { redock(); onFailure(); }
          return;
        }
        const doc = child.document;
        const base = doc.createElement('base');
        base.href = document.baseURI;
        doc.head.appendChild(base);
        for (const style of document.querySelectorAll('style, link[rel=stylesheet]')) {
          const clone = style.cloneNode(true) as HTMLElement;
          if (style instanceof HTMLLinkElement) clone.setAttribute('href', style.href);
          doc.head.appendChild(clone);
        }
        const copyTheme = () => {
          for (const key of ['class', 'style', 'data-theme-mode', 'data-studio-theme'] as const) {
            doc.documentElement.toggleAttribute(key, document.documentElement.hasAttribute(key));
            const value = document.documentElement.getAttribute(key);
            if (value !== null) doc.documentElement.setAttribute(key, value);
          }
        };
        copyTheme();
        observer = new MutationObserver(copyTheme);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme-mode', 'data-studio-theme'] });
        const frame = doc.createElement('div');
        frame.className = 'monolith-shell detached-editor-frame';
        doc.body.appendChild(frame);
        doc.title = 'MONOLITH · Editors';
        child.addEventListener('pagehide', closed);
        child.addEventListener('blur', blur);
        popupMounted = true;
        blur();
        frame.appendChild(container);
        setDetachedWindow(child);
        setOpening(false);
        child.focus();
      } catch {
        redock();
        onFailure();
      }
    };
    timer = window.setInterval(probe, 75);
    probe();
  };
  return { container, dock, detachedWindow, opening, detach, redock };
}
