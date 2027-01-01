// TCC can block during a system prompt. Keep Node heartbeats and active turns on the main thread.
import { dlopen } from 'bun:ffi';
import { permissionAction, permissionStep } from './node-permissions';

self.onmessage = async ({data}) => {
  const {action,cancelled}=data;
  function checkActive() {
    if (Atomics.load(cancelled,0)) throw Error();
  }
  if (process.platform!=='darwin' || !permissionAction(action)) return postMessage(null);
  try {
    const {symbols}=dlopen('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices',{
      AXIsProcessTrusted:{args:[],returns:'bool'},
      CGPreflightScreenCaptureAccess:{args:[],returns:'bool'},
      CGRequestScreenCaptureAccess:{args:[],returns:'bool'},
    });
    const result=await permissionStep(action,{
      read:()=>({accessibility:symbols.AXIsProcessTrusted(),screen:symbols.CGPreflightScreenCaptureAccess()}),
      requestScreen:()=>{checkActive(); symbols.CGRequestScreenCaptureAccess();},
      async settings(pane) {
        checkActive();
        const url='x-apple.systempreferences:com.apple.preference.security?Privacy_'+(pane==='screen'?'ScreenCapture':'Accessibility');
        if(await Bun.spawn(['/usr/bin/open',url],{stdout:'ignore',stderr:'ignore'}).exited!==0) throw Error();
      }
    });
    postMessage(result);
  } catch { postMessage(null); }
};
