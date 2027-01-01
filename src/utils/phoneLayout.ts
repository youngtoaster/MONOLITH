export type PhoneLayoutMode = 'desktop' | 'phone' | 'inner';

export interface PhoneLayoutInput {
  android: boolean;
  coarsePointer: boolean;
  width: number;
  height: number;
  previewPhone?: boolean;
}

/** Unfolded inner displays get a split studio. Short landscape stays compact. */
export const PHONE_INNER_MIN_WIDTH = 640;
export const PHONE_INNER_MIN_HEIGHT = 600;

export function isPhoneStudio(input: PhoneLayoutInput): boolean {
  if (input.previewPhone || input.android) return true;
  return input.coarsePointer && input.width <= 1100;
}

export function detectPhoneLayout(input: PhoneLayoutInput): PhoneLayoutMode {
  if (!isPhoneStudio(input)) return 'desktop';
  if (input.width >= PHONE_INNER_MIN_WIDTH && input.height >= PHONE_INNER_MIN_HEIGHT) return 'inner';
  return 'phone';
}

export function readPhoneLayoutPreview(search = ''): boolean {
  try {
    return new URLSearchParams(search.startsWith('?') ? search.slice(1) : search).get('phone') === '1';
  } catch {
    return false;
  }
}
