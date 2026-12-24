// Mount on an empty local Vite page with a test transport.
import { mount } from 'svelte';
import FactsScreen from '../src/components/FactsScreen.svelte';
import '../src/app.css';

export function run(request) {
  return mount(FactsScreen,{target:document.body,props:{request,onback(){}}});
}
