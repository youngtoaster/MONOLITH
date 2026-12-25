import { useEffect, useState } from 'react';
import { isAndroidTauriRuntime } from '../engine/tauriBridge';
import { detectPhoneLayout, readPhoneLayoutPreview, type PhoneLayoutMode } from '../utils/phoneLayout';

function measure(): PhoneLayoutMode {
  if (typeof window === 'undefined') return 'desktop';
  return detectPhoneLayout({
    android: isAndroidTauriRuntime() || /\bAndroid\b/i.test(window.navigator.userAgent),
    coarsePointer: window.matchMedia('(pointer: coarse)').matches,
    width: window.innerWidth,
    height: window.innerHeight,
    previewPhone: readPhoneLayoutPreview(window.location.search),
  });
}

export function usePhoneLayout(): PhoneLayoutMode {
  return usePhoneViewport().layout;
}

export function usePhoneViewport(): { layout: PhoneLayoutMode; width: number; height: number } {
  const [viewport, setViewport] = useState(() => ({
    layout: measure(),
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));
  useEffect(() => {
    const update = () => setViewport({
      layout: measure(),
      width: window.innerWidth,
      height: window.innerHeight,
    });
    update();
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('resize', update);
    const coarse = window.matchMedia('(pointer: coarse)');
    coarse.addEventListener('change', update);
    return () => {
      window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('resize', update);
      coarse.removeEventListener('change', update);
    };
  }, []);
  return viewport;
}
