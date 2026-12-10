import logicProIcon from '../assets/import/logic-pro.png';
import flStudioIcon from '../assets/import/fl-studio.png';

export const projectImportFormats = {
  logic: { name: 'Logic Pro', icon: logicProIcon, fileType: '.logicx' },
  fl: { name: 'FL Studio', icon: flStudioIcon, fileType: '.flp' },
} as const;
