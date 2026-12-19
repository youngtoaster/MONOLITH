import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/plus-jakarta-sans/400.css';
import '@fontsource/plus-jakarta-sans/500.css';
import '@fontsource/plus-jakarta-sans/600.css';
import '@fontsource/plus-jakarta-sans/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import App from './App';
import { startDiscordDawPresence } from './engine/discordDawPresence';
import { windowsLanHost } from './engine/windowsLanHost';
import './index.css';
import './studio-black.css';
import './vector.css';

void startDiscordDawPresence();
const lanHostAdapter = windowsLanHost();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App lanHostAdapter={lanHostAdapter} />
  </StrictMode>
);
