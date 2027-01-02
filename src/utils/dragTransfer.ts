export interface ActivePluginDrag {
  sourceTrackId: string;
  pluginId: string;
  pluginName: string;
  sourceIndex: number;
  shiftOrigin: boolean;
}

export interface ActiveSendDrag {
  sourceTrackId: string;
  sendId: string;
  busName: string;
  shiftOrigin: boolean;
}

export const PLUGIN_DRAG_MIME = 'application/x-monolith-plugin';
export const SEND_DRAG_MIME = 'application/x-monolith-send';

let currentPluginDrag: ActivePluginDrag | null = null;
let currentSendDrag: ActiveSendDrag | null = null;

export function setActivePluginDrag(drag: ActivePluginDrag | null): void {
  currentPluginDrag = drag;
}

export function getActivePluginDrag(): ActivePluginDrag | null {
  return currentPluginDrag;
}

export function setActiveSendDrag(drag: ActiveSendDrag | null): void {
  currentSendDrag = drag;
}

export function getActiveSendDrag(): ActiveSendDrag | null {
  return currentSendDrag;
}
