import { invoke } from '@tauri-apps/api/core';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

const POPUP_TIMEOUT_MS = 5000;
const WORKSPACE_PREFIX = 'about:blank#monolith-editor-workspace-';

export function useDetachedWorkspace(onFailure: (phase: string) => void) {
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
  const popupToken = useRef<string | null>(null);
  const cleanup = useRef<(() => void) | null>(null);

  const redock = useCallback(() => {
    cleanup.current?.();
    cleanup.current = null;
    container.dispatchEvent(new Event('monolith-workspace-blur'));
    dock.current?.appendChild(container);
    const child = popup.current;
    popup.current = null;
    const token = popupToken.current;
    popupToken.current = null;
    try { child?.close(); } catch { /* Native disposal below remains available. */ }
    if (token) void invoke('finish_editor_popup', { token, adopted: false }).catch(() => {});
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
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    const workspaceUrl = WORKSPACE_PREFIX + token;
    const child = window.open(workspaceUrl, '_blank', 'popup=yes,width=1100,height=690,resizable=yes');
    if (!child) { onFailure('blocked'); return; }
    popup.current = child;
    popupToken.current = token;
    setOpening(true);
    const started = performance.now();
    let observer: MutationObserver | undefined;
    let timer = 0;
    let popupMounted = false;
    let popupShown = false;
    let candidate: Document | undefined;
    let phase = 'window initializing';
    const fail = (reason: string) => {
      if (popup.current !== child) return;
      redock();
      onFailure(reason);
    };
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
      if (performance.now() - started > POPUP_TIMEOUT_MS && !popupShown) {
        fail(phase);
        return;
      }
      let doc: Document;
      try {
        if (child.closed) {
          if (popupMounted) redock();
          else phase = 'window proxy not bound';
          return;
        }
        const href = child.location.href;
        // WebView2 may expose the initial, replaceable about:blank before its
        // assigned popup navigation commits. Do not move the only live editor
        // into that document or acknowledge its native HWND.
        if (href !== workspaceUrl) {
          if (popupMounted) redock();
          else phase = href === 'about:blank' ? 'reserved document still committing' : 'reserved document unavailable';
          return;
        }
        if (child.opener !== window) {
          if (popupMounted) redock();
          else phase = 'opener not bound';
          return;
        }
        doc = child.document;
      } catch {
        if (popupMounted) redock();
        else phase = 'document access pending';
        return;
      }
      if (popupMounted) {
        if (doc !== candidate) redock();
        return;
      }
      if (!doc.head || !doc.body || doc.readyState === 'loading' || candidate !== doc) {
        candidate = doc;
        phase = 'document initializing';
        return;
      }
      try {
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
        if (container.ownerDocument !== doc || !container.isConnected || child.document !== doc) {
          throw new Error('Live editor was not attached to the reserved document.');
        }
        // The native child is initially hidden. Show only after the live DOM
        // has moved; browsers without the native bridge already show it.
        phase = 'native acknowledgement pending';
        const show = '__TAURI_INTERNALS__' in window
          ? invoke('finish_editor_popup', { token, adopted: true })
          : Promise.resolve();
        void show.then(() => {
          if (popup.current !== child) return;
          popupShown = true;
          setDetachedWindow(child);
          setOpening(false);
          child.focus();
        }).catch(() => fail('native window not ready'));
      } catch {
        fail('editor attach failed');
      }
    };
    timer = window.setInterval(probe, 75);
    probe();
  };
  return { container, dock, detachedWindow, opening, detach, redock };
}
