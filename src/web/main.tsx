import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ws } from './state/ws';
import { handleServerMessage, useStore } from './state/store';
import './styles/app.css';
import './styles/themes.css';
import './styles/tasks.css';
import './skins/mc-classic';
import './skins/anime-sakura';
import './skins/rikka-eye';
import './skins/white-lace';

ws.on(handleServerMessage);
ws.statusListeners.add((s) => useStore.setState({ wsStatus: s }));
ws.connect();
createRoot(document.getElementById('root')!).render(<App />);
