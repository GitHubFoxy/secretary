import '/src/app.css';
import {mount} from 'svelte';
import Profile from '/src/components/ProfileScreen.svelte';
import VoiceMode from '/src/components/VoiceMode.svelte';
import {savedRoute} from '/src/call-route.js';

window.savedRoute = () => { const {id, voice} = savedRoute(); return {id, voice}; };
window.previews = [];
window.starts = [];
window.frames = 0;
window.volumeEvents = [];
if (location.search.includes('legacy')) window.SecretaryCallVolume = {postMessage: action => volumeEvents.push(action)};
else window.SecretaryCallAudio = {postMessage(action) {
  volumeEvents.push(action);
  if (action === 'start') this.onmessage({data:'ready'});
}};
const options = (...ids) => ids.map(id => ({id, name:id}));
const realtime = {
  models:async () => location.search.includes('cascadeOnly') ? [] : [{id:'gpt-realtime-mini', voices:['marin','cedar']}],
  catalog:async () => ({
    asr:location.search.includes('missingAsr') ? options('first') : options('first','second'), llm:[...options('one','two'), {id:'voice-pag/qwen3.8-flash',name:'qwen3.8-flash'}],
    tts:[{id:'cloud', voices:['a']}, {id:'other', voices:['b','c']}],
  }),
  preview:async (tts, voice) => {
    previews.push([tts,voice]);
    if (voice === 'b') throw Error();
    return {audio:btoa('\0\0'.repeat(2400))};
  },
  start(model, voice, event) {
    starts.push({model, voice});
    window.receive = event;
  },
  audio() { frames++; },
  commit(turnId) { window.turnId = turnId; },
  played(id) { window.playedId = id; },
  stop() {}, cancel() {},
};
const props = {connected:true, realtime};
if (location.search.startsWith('?call')) {
  window.pcmStarts = 0;
  const start = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function(...args) {
    start.apply(this, args);
    pcmStarts++;
  };
  navigator.mediaDevices.getUserMedia = async () => {
    if (location.search.includes('deny')) throw new DOMException('Denied','NotAllowedError');
    const context = new AudioContext();
    const output = context.createMediaStreamDestination();
    window.speak = () => {
      const tone = context.createOscillator();
      tone.connect(output);
      tone.start();
      tone.stop(context.currentTime + 1);
    };
    return output.stream;
  };
  mount(VoiceMode, {target:document.body, props:{...props, view:'full', running:true, processing:true, speaking:true}});
} else {
  mount(Profile, {target:document.body, props:{
    ...props, initialScreen:'calls', callActive:!!location.search, secretary:{harness:'codex', model:'text', status:'running', secretary:true},
  }});
}
