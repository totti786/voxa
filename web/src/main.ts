import '@fontsource-variable/archivo/wdth.css';
import '@fontsource-variable/alexandria/wght.css';
import './ui/styles.css';
import { registerSW } from 'virtual:pwa-register';
import { VoiceApp } from './app.js';
import { renderApp } from './ui/app.js';
import { signalingUrl } from './config.js';
import { watchPage } from './native/page.js';
import { isOnlyTabInCall, takeSavedCall } from './state/session.js';

const app = new VoiceApp(signalingUrl());

const container = document.getElementById('app');
if (container) renderApp(container, app);

// Offered in the lobby and never forced: reloading by itself would end a call.
const updateServiceWorker = registerSW({
  onNeedRefresh: () => app.store.setState({ applyUpdate: () => void updateServiceWorker(true) }),
});

watchPage(app);

const call = takeSavedCall();
if (call) void isOnlyTabInCall().then((only) => only && app.rejoin(call));
