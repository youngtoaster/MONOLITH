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
  const [layout, setLayout] = useState<PhoneLayoutMode>(measure);
  useEffect(() => {
    const update = () => setLayout(measure());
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
  return layout;
}
