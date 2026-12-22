import type { Skills } from './skills';
import { readFileSync } from 'node:fs';
import { hostPath, mcpPort, secretaryFolder, previewUrl } from './config';
import { createApp, deleteApp, getApp, listApps, publishHtml, setAppPinned, updateApp } from './preview';
import { storeFile } from './files';
import { modelDetails } from './models';
import { deliveryGuide, specialistModel } from './persona';
import { type DeliveryMode, isSpecialist, SECRETARY_ID } from './session';
import { SessionCreationRejected, type Sessions } from './sessions';
import { checkChild, checkCreator } from './mcp-creation';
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

const deliveryModes = ['follow_up', 'steer', 'interrupt'] satisfies DeliveryMode[];
const clientUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const remoteTools = new Set(['list', 'send', 'read', 'stop']);

type ToolContext = {
  sessions: Sessions;
  callerId: number;
  authorized: () => boolean;
  allowed: number[];
  sudo: Sudo;
  secrets: Secrets;
  skills: Skills;
  root: string;
  previewBase: string | undefined;
  cameraFrame: () => Promise<string>;
  resolveTarget: (callerId: number, isSecretary: boolean, id: unknown, allowSelf?: boolean) => ReturnType<Sessions['get']>;
  availableModels: () => Promise<Record<string, { id: string; reasoning: string[] }[]>>;
};

function toolDefinitions(isSecretary: boolean, harnesses: string[], replies = false, voice = false, nodeId: string | null = null) {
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
        return skills.propose(callerId, args.name, args.content, args.reason);
      },
    ],
    ['recall', 'Найти сообщения в истории своей Session.', { query: { type: 'string' } }, ['query'],
      async ({ sessions, callerId }: ToolContext, args: any) => {
        if (typeof args.query !== 'string') throw new Error('Укажите query');
        return sessions.recall(callerId, args.query);
      },
    ],
    [
      'list',
      remote ? 'Показать своих Workers на этой Node.' : `Показать список ${targetGen} (id, имя, папка, harness, модель, статус, node_id), машины nodes и доступные на этом Host модели с уровнями reasoning. Скрытые владельцем — завершённые — показываются только с hidden: true.`,
      { hidden: { type: 'boolean', description: 'Показать только скрытые владельцем' } },
      [],
      async ({ sessions, callerId, availableModels }: ToolContext, args: any) => {
        const all = sessions.list().filter(s => (isSecretary ? isSpecialist(s) : s.parent_id === callerId) && !!s.hidden === (args.hidden === true));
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
        mode: { type: 'string', enum: deliveryModes, description: deliveryGuide + ' Явный mode возвращает queueId, mode и delivery.' },
        clientMessageId: { type: 'string', format: 'uuid', pattern: clientUuid.source, description: 'UUID v4 в нижнем регистре с mode, в том числе при создании с follow_up. После обрыва повтори идентичный запрос с тем же UUID. Без ключа возможен дубль.' },
        immediate: { type: 'boolean', description: 'Совместимость без mode. true означает interrupt только с id, false — follow_up.' },
        name: { type: 'string', minLength: 1, description: isSecretary ? 'Короткое имя Specialist по области ответственности (например, Заметки, [Название проекта], Исследователь, Общий)' : 'Короткое имя Worker по сути задачи' },
        folder: { type: 'string', description: isSecretary ? 'Рабочая папка (обязательно без id)' : 'Рабочая папка или путь к git worktree (по умолчанию твоя папка)' },
        ...(isSecretary ? { node: { type: 'string', description: 'Имя Node из list для нового Specialist. Без node используется Host.' } } : {}),
        ...(!isSecretary && !remote ? { worktree: { type: 'boolean', description: 'Создать Worker в отдельном git worktree от текущего HEAD; без id и folder' } } : {}),
        harness: { type: 'string', enum: harnesses, description: 'Harness (по умолчанию — см. описание send)' },
        model: { type: 'string', description: 'Модель из list (по умолчанию — см. описание send)' },
        reasoning: { type: 'string', description: 'Уровень reasoning из list (по умолчанию — см. описание send)' },
      },
      ['message'],
      async ({ sessions, callerId, root, resolveTarget, authorized }: ToolContext, args: any) => {
        if (typeof args.message !== 'string' || !args.message.trim()) throw new Error('Пустое сообщение');
        const { mode, immediate, clientMessageId } = args;
        if (args.id !== undefined && !Number.isSafeInteger(args.id)) throw new Error('Некорректный id');
        if (mode !== undefined && !deliveryModes.includes(mode)) throw new Error('Некорректный mode');
        if (immediate !== undefined && (typeof immediate !== 'boolean' || mode !== undefined)) throw new Error('Укажите boolean immediate без mode');
        if (args.id === undefined && (immediate || (mode !== undefined && mode !== 'follow_up'))) throw new Error('Создание допускает только follow_up');
        if (clientMessageId !== undefined && (mode === undefined || typeof clientMessageId !== 'string' || !clientUuid.test(clientMessageId))) {
          throw new Error('Для clientMessageId нужны UUID v4 и mode');
        }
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
          if (clientMessageId && sessions.creations.has(clientMessageId)) {
            throw new Error('clientMessageId уже использован для создания');
          }
          if (isSecretary) return sessions.sendToSpecialist(args.id, args.message, { delegated: true, mode, immediate, clientMessageId });
          const target = resolveTarget(callerId, isSecretary, args.id);
          if (mode !== undefined) {
            target.requireAccess();
            const receipt = target.sendDelegated(args.message, mode, clientMessageId);
            return { id: target.id, status: status(target), ...receipt };
          }
          target.send(args.message, undefined, immediate);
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
        using reservation = sessions.reserveChild(callerId);
        if (clientMessageId) checkCreator(sessions, callerId, nodeId);
        const creation = clientMessageId ? sessions.creations.reserve(callerId, clientMessageId, args) : undefined;
        if (creation?.replay) {
          const { id, queueId } = creation;
          const child = checkChild(sessions, callerId, id, destination);
          const delivery = child.deliveryStatus(queueId);
          if (!delivery) throw new Error('Результат доставки неизвестен. Проверьте историю');
          const { folder, branch } = child.info;
          return { id, status: status(child), queueId, mode, delivery, ...(args.worktree ? { folder, branch } : {}) };
        }
        let worktree;
        let phase: 'prepare' | 'create' | 'send' = 'prepare';
        let child;
        try {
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
          const settings = { nodeId: destination, harness, model, reasoning, folder, parentId: callerId, name: args.name.trim() };
          if (args.worktree === true) {
            await sessions.check(settings);
            worktree = await createWorktree(folder);
          }
          phase = 'create';
          child = await sessions.create({ ...settings, folder: worktree?.folder ?? folder, branch: worktree?.branch });
          if (creation) {
            if (!authorized()) throw new Error('Права вызова изменились');
            checkCreator(sessions, callerId, nodeId);
            checkChild(sessions, callerId, child.id, destination);
            creation.bind(child.id);
          }
          if (child.info.node_id !== destination) throw new Error('Неверная машина сессии');
          phase = 'send';
          let receipt;
          if (mode === undefined) child.send(args.message);
          else receipt = child.sendDelegated(args.message, mode, clientMessageId);
          return { id: child.id, status: status(child), ...receipt, ...(worktree ? { folder: worktree.folder, branch: worktree.branch } : {}) };
        } catch (error) {
          // A lost response from create or send does not prove that the operation failed.
          if (creation && (phase === 'send' || (phase === 'create' && !child && !(error instanceof SessionCreationRejected)))) {
            throw new Error('Результат создания неизвестен. Повторите с тем же UUID или проверьте list и read', { cause: error });
          }
          if (child) sessions.delete(child.id);
          if (worktree) {
            try { await worktree.remove(); } catch (cleanup) { throw new Error(`${error}; не удалось удалить worktree ${worktree.folder}: ${cleanup}`); }
          }
          creation?.release();
          throw error;
        }
      },
    ],
    [
      'read',
      remote ? 'Прочитать текст сообщений своего Worker.' : `Прочитать последние сообщения ${target} по id. По умолчанию возвращает последние 10 очищенных сообщений диалога (user, agent, report, error); передай raw: true для сырых событий.`,
      {
        id: { type: 'number', description: `id ${target}` },
        queueId: { type: 'integer', minimum: 1, description: 'Вместо истории вернуть delivery сообщения из send по id и queueId.' },
        limit: { type: 'number', description: 'Сколько сообщений вернуть (1–100, по умолчанию 10)' },
        ...(!remote ? { raw: { type: 'boolean', description: 'Вернуть сырые события harness вместо очищенных сообщений' } } : {}),
      },
      ['id'],
      async ({ sessions, callerId, resolveTarget }: ToolContext, args: any) => {
        const target = resolveTarget(callerId, isSecretary, args.id, isSecretary);
        if (args.queueId !== undefined) {
          const { queueId } = args;
          if (!Number.isSafeInteger(args.id) || !Number.isSafeInteger(queueId) || queueId < 1 || args.raw || args.limit !== undefined) throw new Error('Укажите только id и положительный целый queueId');
          target.requireAccess();
          const delivery = target.deliveryStatus(queueId);
          if (delivery === undefined) throw new Error('Квитанция не найдена');
          return { id: target.id, queueId, delivery };
        }
        const limit = Math.max(1, Math.min(100, Math.trunc(Number(args.limit) || 10)));
        if (remote) {
          if (args.raw) throw new Error('Сырые события недоступны');
          return sessions.chatHistory(target.id, limit).flatMap(m =>
            m.kind === 'user' || m.kind === 'agent' ? [{ kind: m.kind, text: m.text }] : []);
        }
        if (args.raw === true) {
          return target.events(limit).map(event => Array.isArray(event.images) ? { ...event, images: event.images.length } : event);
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
        const target = resolveTarget(callerId, isSecretary, args.id);
        sessions.stop(target.id);
        return { ok: true };
      },
    ],
    ['hide', `Скрыть или вернуть ${target} в боковой панели только по прямой просьбе владельца.`, { id: { type: 'number' }, hidden: { type: 'boolean' } }, ['id', 'hidden'],
      async ({ sessions, callerId }: ToolContext, args: any) => {
        const target = sessions.get(args.id);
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
    ], ['camera_frame', 'Получить кадр включённой камеры Voice Call по просьбе владельца. Возвращает путь к файлу.', {}, [],
      async ({ cameraFrame }: ToolContext, args: any) => {
        if (!isSecretary) throw new Error('Неизвестный инструмент');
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
  ].filter(([name]) => (!voice || name === 'call_task') && (!remote || remoteTools.has(String(name)))).map(([name, description, properties, required, call]) => ({ name, description, inputSchema: { type: 'object', properties, required }, call }));
}

function schemas(tools: ReturnType<typeof toolDefinitions>) {
  return tools.map(({call, ...schema}) => schema);
}

export function toolsFor(isSecretary: boolean, harnesses: string[], replies = false) {
  return schemas(toolDefinitions(isSecretary, harnesses, replies));
}

export function serveMcp(sessions: Sessions, { port = mcpPort, listModels = modelDetails as ModelList, root = secretaryFolder, previewBase = previewUrl, onAppsChanged = () => {}, cameraFrame = async (): Promise<string> => { throw new Error('Камера не включена'); } } = {}) {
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

  function resolveTarget(callerId: number, isSecretary: boolean, id: unknown, allowSelf = false) {
    const target = sessions.get(id);
    const nodeId = sessions.get(callerId).info.node_id;
    if (nodeId !== null && target.info.node_id !== nodeId) throw new Error('Нет доступа к Session');
    if (!allowSelf && target.id === callerId) throw new Error('Нельзя выполнить это действие для самой себя');
    if (target.id === SECRETARY_ID && !allowSelf) throw new Error('Нельзя выполнить это действие для Secretary Agent');
    if (!isSecretary && target.info.parent_id !== callerId) throw new Error('Нет доступа к чужой сессии');
    return target;
  }

  async function call(callerId: number, isSecretary: boolean, tools: ReturnType<typeof toolDefinitions>, name: string, args: any, authorized: () => boolean) {
    const allowed = isSecretary ? sessions.list().filter(s => s.id === SECRETARY_ID || isSpecialist(s)).map(s => s.id) : [callerId, SECRETARY_ID];
    // Before #58 only Secretary had delegate(task). Keep it out of discovery.
    if (name === 'delegate' && isSecretary) {
      name = 'send';
      if ('task' in args) {
        if ('message' in args) throw new Error('Укажите task или message');
        const { task, ...rest } = args;
        args = { ...rest, message: task };
      }
    }
    const tool = tools.find(tool => tool.name === name);
    if (!tool) throw new Error('Неизвестный инструмент');
    const result = await (tool.call as (context: ToolContext, args: any) => Promise<unknown>)({ sessions, callerId, authorized, allowed, sudo, secrets, skills, root, previewBase, cameraFrame, resolveTarget, availableModels }, args);
    if (name === 'apps' && ['update', 'pin', 'unpin', 'delete'].includes(args.action)) onAppsChanged();
    return result;
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(req) {
      const host = req.headers.get('host');
      if (host !== `127.0.0.1:${server.port}` || req.headers.has('origin')) return new Response('Forbidden', { status: 403 });
      const path = new URL(req.url).pathname;
      const match = /^\/mcp\/(\d+)$/.exec(path);
      if (!match || req.method !== 'POST') return new Response(null, { status: 405 });
      const callerId = match[1] ? Number(match[1]) : SECRETARY_ID;
      const authorized = () => sessions.authorizeMcp(callerId, req.headers.get('authorization'));
      if (!authorized()) return new Response('Unauthorized', { status: 401 });
      let caller;
      try { caller = sessions.get(callerId).info; } catch { return new Response('Session not found', { status: 404 }); }
      const isSecretary = caller.id === SECRETARY_ID;
      if (!isSecretary && !isSpecialist(caller)) return new Response('Forbidden', { status: 403 });

      const record = isSecretary ? secretary.delegationRecorder() : undefined;
      const source = isSecretary ? secretary.callSource : undefined;
      const restricted = isSecretary && sessions.voiceMcp;
      const msg = await req.json();
      if (!authorized()) return new Response('Unauthorized', { status: 401 });
      if (msg.id === undefined) return new Response(null, { status: 202 });
      const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: msg.id, result });
      if (msg.method === 'initialize') return ok({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'secretary', version: '0.1' } });
      const nodeId = caller.node_id;
      const changed = isSecretary && (source !== secretary.callSource || restricted !== sessions.voiceMcp);
      const nodes = sessions.nodes;
      const harnesses = nodeId !== null ? nodes.find(n => n.id === nodeId)?.harnesses ?? [caller.harness]
        : isSecretary ? [...new Set([...sessions.harnesses, ...nodes.flatMap(n => n.harnesses)])] : sessions.harnesses;
      const tools = changed ? [] : toolDefinitions(isSecretary, harnesses, !!secretary.replyToken, restricted || !!source, nodeId);
      if (msg.method === 'tools/list') return ok({ tools: schemas(tools) });
      if (msg.method === 'tools/call') {
        const delegation = msg.params?.name === 'send' || msg.params?.name === 'delegate';
        try {
          if (changed)
            throw new Error('Голосовой ход изменился');
          const result = await call(callerId, isSecretary, tools, msg.params.name, msg.params.arguments || {}, authorized);
          if (record && delegation) {
            const {id, status} = result as {id:number; status:string};
            record(id, status === 'queued' ? 'queued' : 'accepted');
          }
          return ok({ content: [{ type: 'text', text: JSON.stringify(result) }] });
        }
        catch (error) {
          if (record && delegation) {
            const id = msg.params.arguments?.id;
            record(Number.isSafeInteger(id) && id > 0 ? id : 0, 'error');
          }
          const text = nodeId === null ? String(error)
            : remoteTools.has(msg.params?.name) ? 'Операция Worker недоступна' : 'Неизвестный инструмент';
          return ok({ isError: true, content: [{ type: 'text', text }] });
        }
      }
      return Response.json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    },
  });
  return server;
}
