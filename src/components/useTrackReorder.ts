import { useEffect, useRef, useState } from 'react';
import type { MouseEvent, PointerEvent, RefObject } from 'react';
import { useDawStore } from '../store/useDawStore';

type Gesture = {
  id: string;
  row: HTMLElement;
  pointer: number;
  startY: number;
  x: number;
  y: number;
  moved: boolean;
  copy: boolean;
  frame?: number;
};

export function useTrackReorder(
  viewport: RefObject<HTMLDivElement | null>, lanes: RefObject<HTMLDivElement | null>, stickyHeight: number,
) {
  const active = useRef<Gesture | null>(null);
  const suppressClick = useRef<string | null>(null);
  const [trackDrop, setTrackDrop] = useState<{ id: string; after: boolean } | null>(null);
  const [draggingTrackId, setDraggingTrackId] = useState<string | null>(null);
  const clear = () => {
    const drag = active.current;
    if (!drag) return;
    if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
    if (drag.moved) suppressClick.current = drag.id;
    active.current = null;
    setTrackDrop(null);
    setDraggingTrackId(null);
  };

  useEffect(() => {
    const cancel = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !active.current) return;
      e.preventDefault();
      e.stopPropagation();
      clear();
    };
    window.addEventListener('keydown', cancel, true);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('keydown', cancel, true);
      window.removeEventListener('blur', clear);
      clear();
    };
  }, []);

  const targetAt = (drag: Gesture) => {
    const scroll = viewport.current;
    const rows = lanes.current;
    if (!scroll || !rows?.contains(drag.row)) return null;
    const box = scroll.getBoundingClientRect();
    const top = box.top + stickyHeight;
    const bottom = Math.min(box.top + scroll.clientHeight, rows.getBoundingClientRect().bottom);
    if (drag.y < box.top || drag.y > box.bottom) return null;
    const y = Math.max(top + 1, Math.min(bottom - 2, drag.y));
    let row = document.elementFromPoint(drag.x, y)?.closest<HTMLElement>('[data-reorder-track]') ?? null;
    if (!row || !rows.contains(row)) {
      const candidates = rows.querySelectorAll<HTMLElement>('[data-reorder-track]');
      for (const candidate of candidates) {
        const rect = candidate.getBoundingClientRect();
        if (y >= rect.top && y <= rect.bottom) {
          row = candidate;
          break;
        }
      }
    }
    if (!row || row === drag.row || !rows.contains(row)) return null;
    // Dropping name-to-name must move even one row down. The destination
    // is the row's current position, including its expanded automation lane.
    const after = !!(drag.row.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING);
    return { id: row.dataset.reorderTrack!, after };
  };

  const preview = (drag: Gesture) => {
    const scroll = viewport.current;
    if (active.current !== drag || !scroll) return;
    drag.frame = undefined;
    const target = targetAt(drag);
    setTrackDrop(prev => prev?.id === target?.id && prev?.after === target?.after ? prev : target);

    // Continue moving the viewport while the pointer rests at either edge.
    const box = scroll.getBoundingClientRect();
    if (drag.x < box.left || drag.x > box.right) return;
    const delta = drag.y < box.top + stickyHeight + 18 ? -8 : drag.y > box.top + scroll.clientHeight - 18 ? 8 : 0;
    if (!delta || (delta < 0 ? scroll.scrollTop <= 0 : scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight)) return;
    drag.frame = requestAnimationFrame(() => {
      scroll.scrollTop += delta;
      preview(drag);
    });
  };

  const trackDragHandlers = (id: string) => ({
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (!e.isPrimary || e.button !== 0 || active.current) return;
      suppressClick.current = null;
      const target = e.target as Element;
      const grip = target.closest<HTMLElement>('[data-track-grip]');
      if (!grip && (e.pointerType === 'touch' || target.closest('button, label, input, select, [role="separator"]'))) return;
      const row = e.currentTarget.closest<HTMLElement>('[data-reorder-track]')!;
      active.current = { id, row, pointer: e.pointerId, startY: e.clientY, x: e.clientX, y: e.clientY, moved: false, copy: e.shiftKey };
      // Preserve normal clicks on the name (rename) and grip (menu).
      (grip ?? e.currentTarget).setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      const drag = active.current;
      if (!drag || drag.pointer !== e.pointerId || (!drag.moved && Math.abs(e.clientY - drag.startY) < 4)) return;
      if (!drag.moved) {
        drag.moved = true;
        setDraggingTrackId(id);
      }
      drag.x = e.clientX;
      drag.y = e.clientY;
      drag.copy = drag.copy || e.shiftKey;
      if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
      preview(drag);
    },
    onPointerUp: (e: PointerEvent<HTMLElement>) => {
      const drag = active.current;
      if (!drag || drag.pointer !== e.pointerId) return;
      drag.x = e.clientX;
      drag.y = e.clientY;
      const copyMode = drag.copy || e.shiftKey;
      const target = drag.moved && targetAt(drag);
      clear();
      if (target) {
        if (copyMode) void useDawStore.getState().duplicateTrack(id, true);
        else useDawStore.getState().moveTimelineTrack(id, target.id, target.after);
      }
    },
    onClickCapture: (e: MouseEvent<HTMLElement>) => {
      // Pointer capture sends a click back to the source after reordering.
      // Do not switch an active MIDI recording to the dragged instrument.
      if (suppressClick.current !== id || !e.detail) return;
      suppressClick.current = null;
      e.stopPropagation();
    },
    onLostPointerCapture: (e: PointerEvent) => { if (active.current?.pointer === e.pointerId) clear(); },
    onPointerCancel: (e: PointerEvent) => { if (active.current?.pointer === e.pointerId) clear(); },
  });
  return { trackDrop, draggingTrackId, trackDragHandlers };
}
