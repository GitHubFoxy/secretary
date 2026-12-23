import { mcpPort } from './config';

const [verb='help', ...args] = process.argv.slice(2);
const help = `secretary todo list [--project ПРОЕКТ]
secretary todo search ЗАПРОС [--project ПРОЕКТ]
secretary todo add "Дело" ["Ещё дело" ...] [--project ПРОЕКТ]
secretary todo get ID
secretary todo edit ID --version N ["Текст"] [--project ПРОЕКТ]
secretary todo done|reopen|start|delete ID --version N
Ключ терминала — в окне «Мои дела» → CLI. Считайте его через read -rs USER_TODO_ACCESS и export USER_TODO_ACCESS.`;

async function request(command:object) {
  const token = process.env.USER_TODO_ACCESS;
  if (!token) throw Error('Нет ключа. См. secretary todo help');
  const response = await fetch(`http://127.0.0.1:${mcpPort}/todo`,{
    method:'POST', redirect:'error', headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify(command),
  });
  if (!response.ok) throw Error(response.status===403 ? 'Ключ недействителен' : await response.text());
  return response.json();
}

async function run() {
  const i = args.indexOf('--project');
  if (i===args.length-1 && i>=0) throw Error('Укажите проект');
  const project = i<0 ? undefined : args.splice(i,2)[1];
  if (verb==='list' && !args.length || verb==='search' && args.length)
    return request({action:'list',project,query:args.join(' ')});
  if (verb==='add') return request({action:'add',texts:args,project});
  const id = Number(args.shift());
  const v = args.indexOf('--version');
  const version = v<0 ? undefined : Number(args.splice(v,2)[1]);
  const text = args.join(' ');
  if (!Number.isSafeInteger(id) || id<1 || (verb!=='edit' && (args.length || project!==undefined))) throw Error(help);
  const status = new Map([['done','done'],['start','doing'],['reopen','todo']]).get(verb);
  if (verb==='edit' && !args.length && project===undefined) throw Error(help);
  if (!status && !['edit','delete','get'].includes(verb)) throw Error(help);
  if (verb==='get') return request({action:'get',id});
  if (!Number.isSafeInteger(version)) throw Error('Укажите --version из list или get');
  return request({action:verb==='delete'?'delete':'edit',id,version,project,status,text:args.length?text:undefined});
}

try {
  console.log(['help','--help','-h'].includes(verb) ? help : JSON.stringify(await run()));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Ошибка User TODO');
  process.exitCode = 1;
}
