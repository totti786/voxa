import '@fontsource-variable/archivo/wdth.css';
import '@fontsource-variable/alexandria/wght.css';
import './ui/styles.css';
import { registerSW } from 'virtual:pwa-register';
import { VoiceApp } from './app.js';
import { renderApp } from './ui/app.js';
import { signalingUrl } from './config.js';

const app = new VoiceApp(signalingUrl());

const container = document.getElementById('app');
if (container) renderApp(container, app);

// Offered in the lobby and never forced: reloading by itself would end a call.
const updateServiceWorker = registerSW({
  onNeedRefresh: () => app.store.setState({ applyUpdate: () => void updateServiceWorker(true) }),
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void app.handleForegroundResume();
});
