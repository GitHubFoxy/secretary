// На пустой странице Vite. Веб-сокет и HTTP обслуживает синтетический стенд.
import { createClassComponent } from 'svelte/legacy';
import { createConnection } from '../src/connection.js';
import FactsScreen from '../src/components/FactsScreen.svelte';
import '../src/app.css';

export function run(url) {
  let screen;
  const connection = createConnection({
    url,
    onOpen() {
      if (screen) screen.$set({connected:true});
      else screen = createClassComponent({
        component:FactsScreen, target:document.body,
        context:new Map([['hostFetch',fetch.bind(window)]]),
        props:{connected:true, request:connection.request, onback() {}},
      });
    },
    onClose() { screen?.$set({connected:false}); },
    onMessage() {},
  });
  connection.connect();
}
