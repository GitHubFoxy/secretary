export {checkVoiceAccount} from './voice-account.svelte.js';
import {mount} from 'svelte';
import Profile from '../src/components/ProfileScreen.svelte';
import {savedRoute} from '../src/call-route.js';
import '../src/app.css';

// Offline fixture for the profile. No media or external services.
export function showVoicePicker() {
  const account = '00000000-0000-4000-8000-000000000001';
  const option = (source, name, voices) => ({id: source === 'host' ? name : 'voice-'+source+'/'+account+'/'+name, name, voices});
  const realtime = {
    models:async()=>[option('host','Realtime',['Echo']),option('openai','Realtime',['Marin','Cedar']),
      ...['google/gemini-live-1','openai/gpt-realtime-mini','openai/gpt-live-1'].map(id=>({
        ...option('host',id,['default']),id:'voice-vercel/'+id,provider:'vercel',
      }))],
    catalog:async()=>({
      asr:[option('groq','Whisper Large'),option('livekit','Nova 3')],
      llm:[option('openai','GPT-4.1 mini'),option('livekit','GPT-4.1 mini'),option('groq','Llama 3.3'),option('host','Qwen 3')],
      tts:[option('openai','TTS Mini',['Cedar']),option('livekit','Sonic 3',['Aurora','River'])],
    }),
    voiceAccount:async action=>{
      if(action!=='status') throw Error('Unexpected change');
      return {revision:'demo', connected:false, models:[]};
    },
    preview:()=>{throw Error('Unexpected audio');},
  };
  mount(Profile,{target:document.body,props:{initialScreen:'calls',connected:true,realtime,routeHost:'demo'},
    context:new Map([['hostFetch',async()=>Response.json(null)]])});
  return ()=>savedRoute('demo');
}
