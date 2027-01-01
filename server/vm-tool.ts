import type { Provider } from './vm';

export const vmTool = {
  name:'vm_exec',
  description:'Run a shell command on the assigned background Linux machine. Each command starts in /workspace.',
  inputSchema:{type:'object',properties:{script:{type:'string'}},required:['script'],additionalProperties:false},
};

export async function vmCall(params:any, exec:Provider['exec'], signal:AbortSignal) {
  const script=params?.arguments?.script;
  let success=false, text:string;
  try {
    if (params?.tool!==vmTool.name || typeof script!=='string' || !script || script.length>64000)
      throw Error('Ожидается команда vm_exec');
    signal.throwIfAborted();
    text=await exec(script,signal);
    success=true;
  } catch(e) { text=e instanceof Error?e.message:'Ошибка команды Linux'; }
  return {success, contentItems:[{type:'inputText',text:text.slice(0,32000)}]};
}
