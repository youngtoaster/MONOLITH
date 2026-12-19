// Discovery is only a local lookup hint, never a credential or identity.
// The platform advertiser/resolver must still bind to the approved Wi-Fi.
export const MONOLINK_DNS_SD = '_monolink._tcp';
const STUDIO_PREFIX = 'MONOLITH Studio ';

export function publicStudioHint(suffix: string) {
  if (!/^[A-Z0-9]{6,8}$/i.test(suffix)) return null;
  return { serviceType: MONOLINK_DNS_SD, instance: STUDIO_PREFIX + suffix.toUpperCase(), txt: { v: '1' } } as const;
}
