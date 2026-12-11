import { mount } from 'svelte';
import App from './App.svelte';
import './app.css';

const url = new URL(location.href);
if (url.searchParams.has('update')) {
  url.searchParams.delete('update');
  history.replaceState(null, '', url);
}
mount(App, { target: document.getElementById('app') });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
