import type { DitherMode, ExportFormat, ExportScope } from '../types/daw';

export interface SongExportDefaults {
  scope: ExportScope;
  format: ExportFormat;
  dither: DitherMode;
  normalizeLoudness: boolean;
}

export function songExportDefaults(): SongExportDefaults {
  return {
    scope: 'master',
    format: 'wav-24',
    dither: 'none',
    normalizeLoudness: true,
  };
}
