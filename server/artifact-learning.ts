import {toolEvent} from './tool-events';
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
  let completedTool=false;
  return {hint:'',observe(event:unknown) {
    const step=toolEvent(event);
    if (step?.kind==='stepResult' && step.calls.some(call=>call.status==='ok')) completedTool=true;
  },finish(answer:string) {
    if (!completedTool) return;
    const path=answer.trim();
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
