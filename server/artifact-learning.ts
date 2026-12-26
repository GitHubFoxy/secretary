import {verifiedArtifact} from './artifact-proof';
import type {TextVault} from './text-vault';

const title = 'Поиск артефакта';
const layouts = ['dist','out','build','artifacts'];
const reports = ['report.txt','report.json','summary.txt','result.json','report.md','index.html'];
const branches = ['release','preview','staging','production','build','artifacts','main','develop'];

// The only persisted parameters are dictionary entries. Never interpolate a real path,
// task ID, repository content, command, or free-form answer into a skill.
function procedure(branch:string, dir:string, report:string) {
  return [
    '# '+title,
    '1. Сверь список зарегистрированных рабочих деревьев текущего проекта.',
    '2. Выбери другое рабочее дерево ветки '+branch+'. Совпадения имени папки недостаточно.',
    '3. В этом дереве подставь идентификатор из текущего запроса в '+dir+'/{идентификатор}/'+report+'.',
    '4. Проверь, что это обычный непустой файл без символических ссылок. Содержимое не открывай.',
    '5. Верни только абсолютный путь. При отсутствии или неоднозначности уточни у владельца. Ничего не изменяй.',
  ].join('\n');
}

export function artifactLearning(vault:TextVault,scope:string,epoch:number,input:string,folder:string) {
  if (process.platform !== 'linux') return;
  const match = /^(поправка: |исправление: )?(?:найди|покажи|где) артефакт ([a-z0-9][a-z0-9_-]{0,62}) в (?:worktree|рабочем дереве)(?: ветки ([a-z]+))?[.?]?$/iu.exec(input);
  if (!match) return;
  const [, correction, key, branch] = match;
  const current = vault.list(scope,epoch).find(row=>row.name===title);
  if (!branch) {
    if (!current || correction) return;
    return {hint:'Регламент поиска для текущего проекта, только в пределах уже имеющихся прав.\n'+current.text+'\n\n',finish(){}};
  }
  if (!branches.includes(branch) || !!current!==!!correction) return;
  // Keep only matching output lines for this turn. An unrelated successful tool,
  // or a command merely mentioning the path, cannot corroborate the final answer.
  const paths = new Set<string>();
  const searches = new Set<string>();
  function output(value:unknown) {
    if (typeof value!=='string' || value.length>65536) return;
    for (const line of value.split('\n')) {
      if (paths.size<32 && line.startsWith('/') && line.includes('/'+key+'/')) paths.add(line);
    }
  }
  function search(command:unknown) {
    return typeof command==='string' && /(?:^|[\s'"])(?:find|fd|ls|stat|rg|test|realpath)\s/.test(command);
  }
  return {hint:'',observe(event:any) {
    const item=event.params?.item;
    if (event.method==='item/completed' && item?.type==='commandExecution' &&
        item.exitCode===0 && item.status==='completed' && search(item.command)) output(item.aggregatedOutput);
    const blocks=event.message?.content;
    if (Array.isArray(blocks)) for (const b of blocks) {
      if (event.type==='assistant' && b?.type==='tool_use' && b.id &&
          (b.name==='Glob' || (b.name==='Bash' && search(b.input?.command)))) searches.add(b.id);
      if (event.type==='user' && b?.type==='tool_result' && searches.delete(b.tool_use_id) && b.is_error===false)
        output(b.content);
    }
    const u=event.params?.update;
    if (event.method==='session/update' && u?.toolCallId) {
      if (u.sessionUpdate==='tool_call' && (u.kind==='search' || search(u.rawInput?.command))) searches.add(u.toolCallId);
      if (u.sessionUpdate==='tool_call_update' && u.status==='completed' && searches.delete(u.toolCallId) && !u.rawOutput?.isError) {
        if (Array.isArray(u.content)) for (const c of u.content) output(c?.content?.text);
      }
    }
  },finish(answer:string) {
    const path=answer.trim();
    if (!paths.has(path)) return;
    if (!path.startsWith('/') || path.length>4096 || /[\x00-\x1f]/.test(path)) return;
    for (const dir of layouts) for (const report of reports) {
      const relative=dir+'/'+key+'/'+report;
      if (!path.endsWith('/'+relative)) continue;
      if (!verifiedArtifact(folder,branch,relative,path)) return;
      const text=procedure(branch,dir,report);
      if (text!==current?.text) vault.save(scope,epoch,title,text,current?.version ?? 0);
      return;
    }
  }};
}
