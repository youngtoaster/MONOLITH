export interface LanHostRuntime {
  native: boolean;
  label: string;
  userAgent: string;
  protocol: string;
  host: string;
  username: string;
  password: string;
}

/** The app-level capability must independently confirm the native release gate.
 * This presentation check is not a substitute for the plugin's authorization. */
export function isWindowsLanHostRuntime(runtime: LanHostRuntime): boolean {
  return runtime.native && runtime.label === 'main' && /\bWindows NT\b/i.test(runtime.userAgent) &&
    !/\bAndroid\b/i.test(runtime.userAgent) && !runtime.username && !runtime.password &&
    (runtime.protocol === 'tauri:' ? runtime.host === 'localhost' :
      (runtime.protocol === 'https:' || runtime.protocol === 'http:') && runtime.host === 'tauri.localhost');
}
