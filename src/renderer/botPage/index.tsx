// Entry for the bar above a bot's page (botPage.html, main/browser-session/
// BotPageWindow.ts). It loads none of the app: the words and the theme come
// with the state main sends.
import { createRoot } from 'react-dom/client';
import BotPageBar from './BotPageBar';
import '../styles/globals.css';
import '../styles/ui.css';
import './botPage.css';

createRoot(document.getElementById('root')!).render(<BotPageBar />);
