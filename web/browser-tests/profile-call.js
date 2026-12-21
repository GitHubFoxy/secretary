import {mount} from 'svelte';
import Profile from '/src/components/ProfileScreen.svelte';
import {savedRoute} from '/src/call-route.js';
import {activeAsr, loadVoiceOptions} from '/src/call-voice.js';
window.savedRoute = savedRoute;
window.asr = activeAsr(await loadVoiceOptions());
mount(Profile, {target:document.body, props:{
  callActive:!!location.search,
  connected:true, secretary:{harness:'codex', model:'one', secretary:true},
  realtime:{models:async () => [{id:'direct', name:'Direct', voices:['A','B']}]},
  onchangeModel:async item => { window.chosen = item.id; throw Error(); }
}});
