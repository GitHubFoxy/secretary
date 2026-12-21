import { mount } from 'svelte';
import App from './App.svelte';
import './app.css';

mount(App, { target: document.getElementById('app') });
const url = new URL(location.href);
if (url.searchParams.has('update')) {
  url.searchParams.delete('update');
  history.replaceState(history.state, '', url);
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register(import.meta.env.VITE_HOSTED === '1' ? '/sw.js?hosted' : '/sw.js');
