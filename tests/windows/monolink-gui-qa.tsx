import './monolink-gui-qa.css';
import { createRoot } from 'react-dom/client';
import { MonoLinkInAppListingQa } from './components/MonoLinkInAppListingQa';

const root=document.getElementById('root');
if (root) createRoot(root).render(<main>
  <h1>MONOLINK Nearby QA</h1>
  <p>Private Windows test only. This does not install MONOLITH or open any project.</p>
  <MonoLinkInAppListingQa />
</main>);
