import { proposalTool } from './summary-proposal';
import { AndroidActions, androidSchema } from './android';
import { listAllNotes, listNotes, saveNote } from './notes';
import type { Skills } from './skills';
import { readFileSync } from 'node:fs';
import { hostPath, secretaryFolder, previewUrl } from './config';
import { createApp, deleteApp, getApp, listApps, publishHtml, setAppPinned, updateApp } from './preview';
import { storeFile } from './files';
import { modelDetails } from './models';
import { specialistModel } from './persona';
import { isSpecialist, SECRETARY_ID } from './session';
import type { Sessions } from './sessions';
import { createWorktree } from './worktree';
import type { Sudo } from './sudo';
import type { Secrets } from './secrets';

const issuesUrl = 'https://github.com/GitHubFoxy/secretary/issues/new';

// The owner sends the issue from their own GitHub account, so the Host needs no token.
export function issueUrl(title: string, body: string, caller: { harness: string; model: string }, build = buildVersion()) {
  const details = `\n\n---\nВерсия: ${build}\nHarness: ${caller.harness}, модель ${caller.model}\nСистема: ${process.platform} ${process.arch}`;
  return `${issuesUrl}?${new URLSearchParams({ title, body: body.slice(0, 6000) + details, labels: 'needs-triage' })}`;
}

function buildVersion() {
  try { return JSON.parse(readFileSync(new URL('../web/dist/build-version.json', import.meta.url), 'utf8')).version; } catch { return 'неизвестна'; }
}

type ModelList = (harness: string) => Promise<{ id: string; supportedReasoningEfforts: { reasoningEffort: string }[] }[]>;

export const remoteTools = new Set(['list', 'send', 'read', 'stop']);

type ToolContext = {
  sessions: Sessions;
  callerId: number;
  allowed: number[];
  sudo: Sudo;
  secrets: Secrets;
  skills: Skills;
  root: string;
  previewBase: string | undefined;
  android: AndroidActions;
  device?: (event:object)=>void;
  cameraFrame?: () => Promise<string>;
  recheckSend: () => void;
  resolveTarget: (id: unknown, allowSelf?: boolean) => ReturnType<Sessions['get']>;
  availableModels: () => Promise<Record<string, { id: string; reasoning: string[] }[]>>;
};

function toolDefinitions(isSecretary: boolean, harnesses: string[], replies = false, camera = false, nodeId: string | null = null, independentVoice = false) {
  const remote = nodeId !== null;
  const target = isSecretary ? 'Specialist' : 'Worker';
  const targetGen = isSecretary ? 'Specialists' : 'твоих Workers';
  return [
    ...(isSecretary && replies ? [[
      'reply_to_user', 'Отправить ответ владельцу в основной чат.', { text: { type: 'string' } }, ['text'],
      async ({ sessions, callerId }: ToolContext, args: any) => {
        if (callerId !== SECRETARY_ID) throw new Error('Допустимо только поле text');
        return sessions.get(SECRETARY_ID).replyToUser(args.text, Object.keys(args).some(key => key !== 'text'));
      },
    ]] : []),
    ['schedule_add', 'Создать расписание: cron из пяти полей или at (ISO 8601 с часовым поясом). Cron использует часовой пояс Host.', { message: { type: 'string' }, session_id: { type: 'number' }, cron: { type: 'string' }, at: { type: 'string' } }, ['message'],
      async ({ sessions, callerId, allowed }: ToolContext, args: any) => {
        const target = args.session_id ?? callerId;
        if (!allowed.includes(target)) throw new Error('Нет доступа к Session');
        return sessions.schedules.add(target, args.message, args.cron, args.at);
      },
    ],
    ['schedule_list', 'Показать доступные расписания.', {}, [],
      async ({ sessions, allowed }: ToolContext, args: any) => {
        return sessions.schedules.list(allowed);
      },
    ],
    ['schedule_remove', 'Удалить расписание по id.', { id: { type: 'number' } }, ['id'],
      async ({ sessions, allowed }: ToolContext, args: any) => {
        return sessions.schedules.remove(args.id, allowed);
      },
    ],
    ['request_secret', 'Запросить секрет у владельца. Если он уже сохранён, передайте replace=true для явного подтверждения замены.', { name: { type: 'string' }, reason: { type: 'string' }, replace: { type: 'boolean' } }, ['name', 'reason'],
      async ({ callerId, secrets }: ToolContext, args: any) => {
        return secrets.request(callerId, args.name, args.reason, args.replace === true);
      },
    ],
    ['sudo_run', 'Запросить подтверждение владельца и выполнить команду с sudo.', { command: { type: 'string' }, reason: { type: 'string' } }, ['command', 'reason'],
      async ({ sessions, callerId, sudo }: ToolContext, args: any) => {
        if (typeof args.command !== 'string' || !args.command.trim() || typeof args.reason !== 'string' || !args.reason.trim()) throw new Error('Укажите command и reason');
        return sudo.request(callerId, args.command, args.reason, sessions.get(callerId).info.folder);
      },
    ],
    ['skill_propose', 'Предложить владельцу создать или изменить skill.', { name: { type: 'string' }, content: { type: 'string' }, reason: { type: 'string' } }, ['name', 'content', 'reason'],
      async ({ callerId, skills }: ToolContext, args: any) => {
        if (Object.hasOwn(args,'auto')) throw new Error('Автопредложение вне хода поправки');
        return skills.propose(callerId, args.name, args.content, args.reason);
      },
    ],
    ...(isSecretary && independentVoice ? [[
      'auto_skill', 'Применить одобренный навык к переданному тексту сводки звонка.', {text:{type:'string',minLength:1,maxLength:16000}}, ['text'],
      async ({sessions}: ToolContext, args: any) => {
        if (Object.keys(args).length !== 1 || typeof args.text !== 'string' || !args.text.trim() || args.text.length > 16000) throw new Error('Проверьте текст сводки');
        return sessions.facts.skills.run(args.text);
      },
    ]] : []),
    ['memory_search', 'Поиск подтверждённых фактов в своей области памяти. Возвращает до пяти записей.', { query: { type:'string' } }, ['query'],
      async ({sessions, callerId}: ToolContext, args: any) => {
        if (typeof args.query !== 'string') throw new Error('Укажите query');
        return sessions.get(callerId).searchMemory(args.query);
      },
    ],
    ['recall', 'Найти сообщения в истории своей Session.', { query: { type: 'string' } }, ['query'],
      async ({ sessions, callerId }: ToolContext, args: any) => {
        if (typeof args.query !== 'string') throw new Error('Укажите query');
        return sessions.recall(callerId, args.query);
      },
    ],
    ['note_list', 'Показать доступные заметки.', {}, [],
      async ({ sessions, callerId }: ToolContext) => visibleNotes(sessions, callerId),
    ],
    ['note_get', 'Прочитать заметку по id.', { id: { type: 'string' } }, ['id'],
      async ({ sessions, callerId }: ToolContext, args: any) => {
        const note = visibleNotes(sessions, callerId).find(note => note.id === args.id);
        if (!note) throw new Error('Заметка не найдена');
        return note;
      },
    ],
    ['note_save', 'Сохранить заметку своей сессии. Без id создаётся новая.', {
      id: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' },
    }, ['text'],
      async ({ sessions, callerId }: ToolContext, { id = crypto.randomUUID(), text, title }: any) => {
        saveNote(sessions.db, callerId, id, text, title);
        return { id };
      },
    ],
    [
      'list',
      remote ? 'Показать своих Workers на этой Node.' : `Показать список ${targetGen} (id, имя, папка, harness, модель, статус, node_id), машины nodes и доступные на этом Host модели с уровнями reasoning. Скрытые владельцем — завершённые — показываются только с hidden: true.`,
      { hidden: { type: 'boolean', description: 'Показать только скрытые владельцем' } },
      [],
      async ({ sessions, callerId, allowed, availableModels }: ToolContext, args: any) => {
        const all = sessions.list().filter(s => (isSecretary ? s.id !== callerId && allowed.includes(s.id) : s.parent_id === callerId) && !!s.hidden === (args.hidden === true));
        const nodes = sessions.nodes;
        if (remote) {
          const children = all.filter(s => s.node_id === nodeId).map(({ id, name, folder, harness, model, reasoning, status }) =>
            ({ id, name, folder, harness, model, reasoning, status, node_id: nodeId }));
          return { sessions: children, nodes: nodes.filter(n => n.id === nodeId), models: {} };
        }
        return { sessions: all, nodes, models: await availableModels() };
      },
    ],
    [
      'send',
      isSecretary
        ? 'Отправить задачу Specialist. С id — пишет существующему (по умолчанию в очередь; immediate: true прерывает ход). Без id — создаёт нового Specialist по name и folder и сразу запускает задачу (harness, model, reasoning — из настройки владельца для новых Specialists, иначе как у тебя).'
        : remote ? 'Создать Worker на своей Node по name или отправить сообщение своему Worker по id. Папка и настройки наследуются.'
        : 'Отправить задачу Worker. С id — пишет существующему (по умолчанию в очередь; immediate: true прерывает ход). Без id — создаёт нового Worker по name (folder необязателен, по умолчанию твоя папка; worktree: true создаёт отдельный worktree от HEAD без незакоммиченных файлов; harness, model, reasoning наследуются).',
      {
        message: { type: 'string', description: 'Текст задачи или сообщения' },
        id: { type: 'number', description: `id существующего ${target}` },
        ...(isSecretary ? { clientMessageId: { type: 'string', format: 'uuid', description: 'UUIDv4 для повторной отправки того же сообщения с id' } } : {}),
        immediate: { type: 'boolean', description: 'Прервать текущий ход и отправить сразу (только с id)' },
        name: { type: 'string', minLength: 1, description: isSecretary ? 'Короткое имя Specialist по области ответственности (например, Заметки, [Название проекта], Исследователь, Общий)' : 'Короткое имя Worker по сути задачи' },
        folder: { type: 'string', description: isSecretary ? 'Рабочая папка (обязательно без id)' : 'Рабочая папка или путь к git worktree (по умолчанию твоя папка)' },
        ...(isSecretary ? { node: { type: 'string', description: 'Имя Node из list для нового Specialist. Без node используется Host.' } } : {}),
        ...(!isSecretary && !remote ? { worktree: { type: 'boolean', description: 'Создать Worker в отдельном git worktree от текущего HEAD; без id и folder' } } : {}),
        harness: { type: 'string', enum: harnesses, description: 'Harness (по умолчанию — см. описание send)' },
        model: { type: 'string', description: 'Модель из list (по умолчанию — см. описание send)' },
        reasoning: { type: 'string', description: 'Уровень reasoning из list (по умолчанию — см. описание send)' },
      },
      ['message'],
      async ({ sessions, callerId, root, resolveTarget, allowed, recheckSend }: ToolContext, args: any) => {
        if (typeof args.message !== 'string' || !args.message.trim()) throw new Error('Пустое сообщение');
        if (args.clientMessageId !== undefined && (!isSecretary || args.id === undefined))
          throw new Error('clientMessageId поддерживается только для существующего Specialist');
        if ('nodeId' in args || 'node_id' in args || ('node' in args && (!isSecretary || args.id !== undefined))) {
          throw new Error('Машину можно выбрать только по имени node для нового Specialist');
        }
        if (remote && args.worktree) throw new Error('worktree недоступен на Node');
        if (args.worktree === true && (isSecretary || args.id !== undefined || args.folder !== undefined)) throw new Error('worktree доступен только для нового Worker без folder');
        function status(session: ReturnType<Sessions['get']>) {
          const id = session.info.node_id;
          if (id && !sessions.nodes.some(n => n.id === id && n.online)) return 'queued';
          return session.info.status;
        }
        if (args.id !== undefined) {
          if (isSecretary) {
            if (!allowed.includes(args.id)) throw new Error('Нет доступа к Session');
            const { clientMessageId } = args;
            const result = sessions.sendToSpecialist(args.id, args.message, { delegated: !independentVoice, immediate: args.immediate === true, clientMessageId });
            if (clientMessageId === undefined) return result;
            const receipt = sessions.db.query<{ pending_id: number | null }, [string, number]>(
              'SELECT pending_id FROM message_receipts WHERE id = ? AND session_id = ?'
            ).get(clientMessageId, result.id);
            return { ...result, queueId: receipt?.pending_id ?? null };
          }
          const target = resolveTarget(args.id);
          target.send(args.message, undefined, args.immediate === true);
          return { id: target.id, status: status(target) };
        }
        if (typeof args.name !== 'string' || !args.name.trim()) throw new Error('Укажите name для новой сессии');
        const caller = sessions.get(callerId).info;
        let destination = nodeId;
        if (args.node !== undefined) {
          const matches = (sessions.nodes).filter(n => n.name === args.node);
          if (matches.length !== 1) throw new Error('Укажите уникальное имя Node из list');
          destination = matches[0].id;
        }
        const folder = typeof args.folder === 'string' && args.folder.trim()
          ? args.folder.trim()
          : (isSecretary ? '' : caller.folder);
        if (!folder) throw new Error('Укажите folder для нового Specialist');
        const base = (isSecretary && specialistModel(root)) || caller;
        const harness = typeof args.harness === 'string' && args.harness.trim() ? args.harness.trim() : base.harness;
        const sameHarness = harness === base.harness;
        const model = typeof args.model === 'string' && args.model.trim()
          ? args.model.trim()
          : (sameHarness ? base.model : '');
        if (!model) throw new Error('При смене harness укажите model из list');
        const reasoning = typeof args.reasoning === 'string' && args.reasoning.trim()
          ? args.reasoning.trim()
          : (sameHarness && model === base.model ? base.reasoning : null);
        using reservation = sessions.reserveChild(callerId);
        if (args.worktree === true) {
          await sessions.check({ harness, model, reasoning });
          recheckSend();
        }
        const worktree = args.worktree === true ? await createWorktree(folder) : null;
        let child: ReturnType<Sessions['get']> | undefined;
        try {
          if (worktree) recheckSend();
          const settings = { nodeId: destination, harness, model, reasoning, folder: worktree?.folder ?? folder, branch: worktree?.branch, parentId: callerId, name: args.name.trim() };
          child = await sessions.create(settings);
          recheckSend();
          if (sessions.get(child.id) !== child || child.info.parent_id !== callerId) throw new Error('Сессия изменилась');
          if (child.info.node_id !== destination) throw new Error('Неверная машина сессии');
          child.send(args.message);
        } catch (error) {
          // Creation publishes the session before the await resumes. Another sender may already own its work.
          if (child) {
            const { id, info: row } = child;
            if (!row || sessions.get(id) !== child || row.parent_id !== callerId ||
                row.status !== 'idle' || child.queue.length || child.events(1).length ||
                sessions.creatingChild(id) || sessions.list().some(s => s.parent_id === id)) throw error;
            sessions.delete(id);
          }
          if (worktree && !sessions.list().some(s => s.folder === worktree.folder)) {
            try { await worktree.remove(); } catch (cleanup) { throw new Error(`${error}; не удалось удалить worktree ${worktree.folder}: ${cleanup}`); }
          }
          throw error;
        }
        return { id: child.id, status: status(child), ...(worktree ? { folder: worktree.folder, branch: worktree.branch } : {}) };
      },
    ],
    [
      'read',
      remote ? 'Прочитать текст сообщений своего Worker.' : `Прочитать последние сообщения ${target} по id. По умолчанию возвращает последние 10 очищенных сообщений диалога (user, agent, report, error); передай raw: true для сырых событий.`,
      {
        id: { type: 'number', description: `id ${target}` },
        limit: { type: 'number', description: 'Сколько сообщений вернуть (1–100, по умолчанию 10)' },
        ...(!remote ? { raw: { type: 'boolean', description: 'Вернуть сырые события harness вместо очищенных сообщений' } } : {}),
      },
      ['id'],
      async ({ sessions, callerId, resolveTarget }: ToolContext, args: any) => {
        const target = resolveTarget(args.id, isSecretary);
        const limit = Math.max(1, Math.min(100, Math.trunc(Number(args.limit) || 10)));
        if (remote) {
          if (args.raw) throw new Error('Сырые события недоступны');
          return sessions.chatHistory(target.id, limit).flatMap(m =>
            m.kind === 'user' || m.kind === 'agent' ? [{ kind: m.kind, text: m.text }] : []);
        }
        if (args.raw === true) {
          return target.events(limit, sessions.facts.afterEvent(target.id)).map(event => Array.isArray(event.images) ? { ...event, images: event.images.length } : event);
        }
        return sessions.chatHistory(target.id, limit).map(m => 'images' in m ? { ...m, images: m.images.length } : m);
      },
    ],
    [
      'stop',
      isSecretary
        ? 'Немедленно остановить Specialist по id вместе с его Workers.'
        : 'Немедленно остановить одного из твоих Workers по id.',
      { id: { type: 'number', description: `id ${target}` } },
      ['id'],
      async ({ sessions, callerId, resolveTarget }: ToolContext, args: any) => {
        const target = resolveTarget(args.id);
        sessions.stop(target.id);
        return { ok: true };
      },
    ],
    ['hide', `Скрыть или вернуть ${target} в боковой панели только по прямой просьбе владельца.`, { id: { type: 'number' }, hidden: { type: 'boolean' } }, ['id', 'hidden'],
      async ({ sessions, callerId, resolveTarget }: ToolContext, args: any) => {
        const target = resolveTarget(args.id);
        if (target.info.parent_id !== callerId) throw new Error('Нет доступа к чужой сессии');
        sessions.setHidden(target.id, args.hidden);
        return { ok: true };
      },
    ],
    [
      'send_file',
      'Показать владельцу файл с Host в твоём чате: картинку, видео, аудио или документ. Владелец сможет открыть его и скачать на устройство.',
      {
        path: { type: 'string', minLength: 1, description: 'Путь к файлу на Host: абсолютный или от твоей папки' },
        caption: { type: 'string', description: 'Подпись к файлу' },
      },
      ['path'],
      async ({ sessions, callerId, root }: ToolContext, args: any) => {
        if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('Укажите path');
        const caller = sessions.get(callerId);
        const file = await storeFile(hostPath(args.path.trim(), caller.info.folder), root);
        caller.showFiles([file], typeof args.caption === 'string' ? args.caption.trim() : '');
        return { name: file.name, size: file.size };
      },
    ],
    ['publish_html', 'Опубликовать HTML-файл или каталог с index.html на 24 часа. Ссылка доступна каждому, у кого она есть.', { path: { type: 'string', minLength: 1 } }, ['path'],
      async ({ sessions, callerId, root, previewBase }: ToolContext, args: any) => {
        if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('Укажите path');
        const caller = sessions.get(callerId);
        const result = await publishHtml(hostPath(args.path.trim(), caller.info.folder), root, previewBase);
        caller.emit({ type: 'agent_preview', ...result });
        return result;
      },
    ],
    ['apps', 'Статические приложения Host. create и open показывают карточку в чате. Ссылка доступна всем, у кого она есть. Закреплённое приложение доступно без ограничения срока.', {
      action: { type: 'string', enum: ['list', 'get', 'open', 'create', 'update', 'pin', 'unpin', 'delete'] },
      id: { type: 'string', description: 'Обязателен для всех действий кроме list и create.' },
      name: { type: 'string', description: 'Название для create или новое название для update.' },
      path: { type: 'string', description: 'HTML-файл или каталог с index.html для create или update.' },
    }, ['action'],
      async ({ sessions, callerId, root, previewBase }: ToolContext, args: any) => {
        const { action } = args;
        if (action === 'list') return listApps(root, previewBase);
        const caller = sessions.get(callerId);
        function field(key: string) {
          const value = args[key];
          if (typeof value !== 'string' || !value.trim()) throw new Error(`Укажите ${key}`);
          return value.trim();
        }
        const path = () => hostPath(field('path'), caller.info.folder);
        if (action === 'create' || action === 'open') {
          const app = action === 'create'
            ? await createApp(field('name'), path(), root, previewBase)
            : await getApp(field('id'), root, previewBase);
          caller.emit({ type: 'agent_preview', ...app });
          return app;
        }
        const id = field('id');
        switch (action) {
          case 'get': return getApp(id, root, previewBase);
          case 'update': {
            const changes: { name?: string; path?: string } = {};
            if (args.name !== undefined) changes.name = field('name');
            if (args.path !== undefined) changes.path = path();
            return updateApp(id, changes, root, previewBase);
          }
          case 'pin':
          case 'unpin': return setAppPinned(id, action === 'pin', root, previewBase);
          case 'delete':
            await deleteApp(id, root, previewBase);
            return { deleted: true };
          default: throw new Error('Неизвестное действие apps');
        }
      },
    ],
    ...(isSecretary ? [['call_task',
      'Только в голосовом ходе Secretary. Запусти одно фоновое поручение по реплике (start, message). Сохрани числовой taskId для status, update (новое полное задание в message) или cancel в том же звонке. Результат придёт отчётом.',
      {action:{type:'string', enum:['start','status','update','cancel']}, message:{type:'string', minLength:1}, taskId:{type:'integer', minimum:1}}, ['action'],
      async ({sessions}: ToolContext, args: any) => sessions.callTasks.run(args),
    ], ['android_action', 'По прямой просьбе владельца. Сначала capabilities. Для действия обязателен target. Нужны включённая служба специальных возможностей, /android on и разблокированный экран. Только verified подтверждает результат. Не повторяй при неопределённом исходе.', androidSchema, ['action'],
      async ({android, device}: ToolContext, args: any) => {
        // Only HTTP MCP may fall back to the sole registered phone.
        if (independentVoice && !device) throw new Error('Нет устройства звонка');
        return android.run(args, device);
      },
    ], ['camera_frame', 'Получить кадр включённой камеры Voice Call по просьбе владельца. Возвращает путь к файлу.', {}, [],
      async ({ cameraFrame }: ToolContext, args: any) => {
        if (!cameraFrame) throw new Error('Неизвестный инструмент');
        return {path: await cameraFrame()};
      },
    ], [
      'report_issue',
      'Подготовить сообщение об ошибке или идее для разработчиков Secretary App. Возвращает ссылку на заполненный GitHub issue: отдай её владельцу, он проверит текст и отправит.',
      {
        title: { type: 'string', minLength: 1, description: 'Коротко, что случилось' },
        body: { type: 'string', minLength: 1, description: 'Что делал владелец, что ожидал, что произошло; текст ошибок, если есть' },
      },
      ['title', 'body'],
      async ({ sessions, callerId }: ToolContext, args: any) => {
        if (!isSecretary) throw new Error('Неизвестный инструмент');
        if (typeof args.title !== 'string' || !args.title.trim() || typeof args.body !== 'string' || !args.body.trim()) throw new Error('Укажите title и body');
        return { url: issueUrl(args.title.trim(), args.body.trim(), sessions.get(callerId).info) };
      },
    ]] : []),
  ].filter(([name]) => (camera || name !== 'camera_frame') && (!remote || remoteTools.has(String(name)))).map(([name, description, properties, required, call]) => ({ name, description, inputSchema: { type: 'object', properties, required }, call }));
}

function schemas(tools: ReturnType<typeof toolDefinitions>) {
  return tools.map(({name, description, inputSchema}) => ({ name: String(name), description: String(description), inputSchema }));
}

export function toolsFor(isSecretary: boolean, harnesses: string[], replies = false) {
  return schemas(toolDefinitions(isSecretary, harnesses, replies));
}


function visibleNotes(sessions: Sessions, callerId: number) {
  const db = sessions.db;
  return (callerId === SECRETARY_ID ? listAllNotes(db) : listNotes(db, callerId)) as { id: string }[];
}

export type McpOptions = {
  port?: number;
  listModels?: ModelList;
  root?: string;
  previewBase?: string;
  onAppsChanged?: () => void;
  android?: AndroidActions;
  device?: (event:object)=>void;
  cameraFrame?: () => Promise<string>;
};

export function createDispatcher(sessions: Sessions, options: McpOptions = {}) {
  return dispatcherFor(sessions, SECRETARY_ID, options, 'internal');
}

export function dispatcherFor(sessions: Sessions, callerId: number, {
  listModels = modelDetails as ModelList, root = secretaryFolder, previewBase = previewUrl,
  onAppsChanged = () => {}, cameraFrame, android = new AndroidActions(), device,
}: McpOptions, transport: 'internal' | { reauthorize: () => void }) {
  const { sudo, secrets, skills } = sessions.approvals;

  const secretary = sessions.get(SECRETARY_ID);
  async function availableModels() {
    const result: Record<string, { id: string; reasoning: string[] }[]> = {};
    await Promise.all(sessions.harnesses.map(async harness => {
      try {
        const list = await listModels(harness);
        result[harness] = list.map(m => ({ id: m.id, reasoning: m.supportedReasoningEfforts.map(e => e.reasoningEffort) }));
      } catch {}
    }));
    return result;
  }

  const isSecretary = callerId === SECRETARY_ID;
  const pilot = () => transport !== 'internal' && isSecretary && secretary.inPilot;
  function definitions() {
    if (pilot()) return [];
    const caller = sessions.get(callerId).info;
    if (!isSecretary && !isSpecialist(caller)) throw new Error('Нет доступа к MCP');
    const nodeId = caller.node_id;
    const nodes = sessions.nodes;
    const harnesses = nodeId !== null ? nodes.find(n => n.id === nodeId)?.harnesses ?? [caller.harness]
      : isSecretary ? [...new Set([...sessions.harnesses, ...nodes.flatMap(n => n.harnesses)])] : sessions.harnesses;
    const tools = toolDefinitions(isSecretary, harnesses, !!secretary.replyToken, !!cameraFrame, nodeId, transport === 'internal');

    // A restricted harness token can outlive the accepted utterance.
    return transport !== 'internal' && isSecretary && sessions.voiceMcp && !secretary.callSource
      ? tools.filter(tool => tool.name === 'call_task')
      : transport === 'internal' || (isSecretary && sessions.voiceMcp)
        ? tools.filter(tool => tool.name !== 'skill_propose') : tools;
  }

  async function execute(name: string, args: Record<string, unknown>): Promise<any> {
    if (pilot() && transport !== 'internal') {
      transport.reauthorize();
      if (name !== 'skill_propose') throw new Error('Неизвестный инструмент');
      return secretary.proposeAuto(args);
    }
    const folder = secretary.info.folder;
    // CallTasks creates private sessions under the Secretary folder, also on custom Hosts.
    const voiceSchedule = name.startsWith('schedule_') && (transport === 'internal' || !!secretary.callSource);
    const allowed = isSecretary ? sessions.list()
      .filter(s => s.id === SECRETARY_ID || ((!voiceSchedule || !s.hidden) && isSpecialist(s) && !s.internal && !s.folder.startsWith(folder + '/call-')))
      .map(s => s.id) : [callerId, SECRETARY_ID];

    function resolveTarget(id: unknown, allowSelf = false) {
      const target = sessions.get(id);
      const nodeId = sessions.get(callerId).info.node_id;
      if (nodeId !== null && target.info.node_id !== nodeId) throw new Error('Нет доступа к Session');
      if (!allowSelf && target.id === callerId) throw new Error('Нельзя выполнить это действие для самой себя');
      if (target.id === SECRETARY_ID && !allowSelf) throw new Error('Нельзя выполнить это действие для Secretary Agent');
      if (isSecretary ? !allowed.includes(target.id) : target.info.parent_id !== callerId) throw new Error('Нет доступа к чужой сессии');
      return target;
    }

    function recheckSend() {
      if (transport !== 'internal') transport.reauthorize();
      sessions.get(callerId).requireAccess();
      if (!definitions().some(tool => tool.name === 'send')) throw new Error('Нет доступа к send');
    }

    const tool = definitions().find(tool => tool.name === name);
    if (!tool) throw new Error('Неизвестный инструмент');
    const result = await (tool.call as (context: ToolContext, args: any) => Promise<unknown>)({ sessions, callerId, allowed, sudo, secrets, skills, root, previewBase, android, device, cameraFrame, resolveTarget, recheckSend, availableModels }, args);
    if (name === 'apps' && ['update', 'pin', 'unpin', 'delete'].includes(String(args.action))) onAppsChanged();
    return result;
  }

  return {
    get androidRegistration() { return device && android.registrationFor(device); },
    schemas: (): { name: string; description: string; inputSchema: any }[] => pilot() && secretary.canProposeAuto ? [proposalTool] : schemas(definitions()),
    execute,
  };
}
