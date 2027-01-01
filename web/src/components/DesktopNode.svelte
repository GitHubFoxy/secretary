<script>
  let { node, origin, request } = $props();
  const link = $derived(node.online && node.desktop?.capability === 'workspaceProbe' &&
    typeof node.desktop.session === 'string' && node.desktop.session ? node.desktop : null);
  const allowed = $derived(link?.allowed === true);
  let pending = $state.raw(null), notice = $state(''), stopped = $state(false), revoked = $state(false);
  let checked = $state(false);
  $effect(() => {
    if (!allowed) {
      checked = false;
      if (pending?.type === 'desktopProbe') {
        pending = null;
        notice = 'Проверка не подтверждена.';
      }
    }
  });
  let events = $state(null), loading = $state(false), auditError = $state(false);
  const labels = {
    paired:'Сопряжение завершено', revoked:'Доступ отозван', disconnected:'Отключение',
    connectedAllowed:'Подключение с разрешением', connectedDenied:'Подключение без разрешения',
    allowed:'Проверка разрешена', denied:'Проверка запрещена',
    probe:'Запрошена проверка', probeConfirmed:'Проверка пройдена', probeUnconfirmed:'Проверка не подтверждена',
    stop:'Запрошена остановка', stopConfirmed:'Пауза подтверждена', stopUnconfirmed:'Остановка не подтверждена'
  };

  async function audit() {
    if (loading) return;
    loading = true;
    auditError = false;
    try {
      events = (await request({type:'desktopAudit',nodeId:node.id},15000)).events;
    } catch {
      auditError = true;
      events = null;
    } finally { loading = false; }
  }

  async function act(type) {
    const revoke = type === 'revokeNode';
    const probe = type === 'desktopProbe';
    if (revoked || pending?.type === 'revokeNode' || (!revoke && (!link || stopped || pending?.type === 'desktopStop'))) return;
    if (probe && (!allowed || pending)) return;
    if (!probe && !confirm(revoke
      ? `Отозвать доступ у «${node.name}»? Для нового подключения понадобится другой код.`
      : `Остановить Desktop на «${node.name}»? Для запуска потребуется команда run на компьютере.`)) return;
    const operation = {type};
    pending = operation;
    checked = false;
    notice = '';
    try {
      const result = await request({type,nodeId:node.id,...(revoke ? {} : {session:link.session})},15000);
      if (pending !== operation) return;
      if (revoke) {
        revoked = true;
        notice = 'Host подтвердил отзыв доступа.';
        return;
      }
      if (result.confirmed !== true || (probe && !allowed)) throw new Error();
      stopped = !probe;
      checked = probe;
      if (stopped) notice = 'Пауза подтверждена. Ждём отключения.';
    } catch {
      if (pending === operation) notice = 'Нет подтверждения. Проверьте состояние компьютера и журнал.';
    } finally {
      if (pending === operation) pending = null;
    }
  }
</script>

<article aria-label={'Desktop · ' + node.name}>
  <header>
    <div>
      <span class="tag">Desktop · {node.platform === 'win32' ? 'Windows' : node.platform === 'linux' ? 'Linux' : 'Windows / Linux'}</span>
      <h3>{node.name}</h3>
    </div>
    <span class:online={!!link && !revoked}>{#if revoked}Отозвано{:else}{link ? 'В сети' : node.online ? 'Нет данных' : 'Не в сети'}{/if}</span>
  </header>
  {#if revoked}
    <p>Для нового подключения понадобится другой код.</p>
  {:else if link}
    <p>{stopped ? 'Запустите агент вручную, чтобы подключиться снова.' : allowed ? 'Проверка разрешена на компьютере.' : 'Проверка запрещена на компьютере.'}</p>
    <p>Проверка создаёт, читает и удаляет только временный тестовый файл.</p>
  {:else}
    <p>Для подключения запустите агент на компьютере. Текущее разрешение неизвестно.</p>
  {/if}
  {#if !revoked}
  <details>
    <summary>Управление на компьютере</summary>
    <p>Linux или PowerShell · Разрешение сохраняется до локального запрета.</p>
    {#if origin}
      <p>Разрешить проверку для этого Host</p>
      <code>bun "$HOME/.secretary-connect/desktop.ts" allow {origin}</code>
    {/if}
    <p>Запретить проверку</p>
    <code>bun "$HOME/.secretary-connect/desktop.ts" deny</code>
    <p>Запустить после остановки</p>
    <code>bun "$HOME/.secretary-connect/desktop.ts" run</code>
  </details>
  {/if}
  {#if link && !revoked}
    <div class="actions">
      <button class="primary" disabled={!allowed || stopped || !!pending} onclick={() => act('desktopProbe')}>Проверить</button>
      <button disabled={stopped || (pending && pending.type !== 'desktopProbe')} onclick={() => act('desktopStop')}>Остановить</button>
    </div>
  {/if}
  {#if checked && allowed}<p class="online" role="status">Компьютер подтвердил проверку файла.</p>{/if}
  {#if pending || notice}
    <p role="status">{pending ? 'Ждём подтверждения…' : notice}</p>
  {/if}
  <footer>
    <button disabled={loading} onclick={audit}>{loading ? 'Загрузка…' : events ? 'Обновить журнал' : 'Журнал'}</button>
    <button class="danger" disabled={revoked || pending?.type === 'revokeNode'} onclick={() => act('revokeNode')}>Отозвать доступ</button>
  </footer>
  {#if auditError}<p role="alert">Не удалось загрузить журнал.</p>{/if}
  {#if events}
    <div class="log">
      <h4>Последние события · {events.length}</h4>
      {#each events as entry}
        <p><time>{new Date(entry.at).toLocaleString('ru-RU')}</time>{Object.hasOwn(labels,entry.event) ? labels[entry.event] : 'Неизвестное событие'}</p>
      {:else}<p>Событий пока нет.</p>{/each}
    </div>
    <button onclick={() => events = null}>Скрыть журнал</button>
  {/if}
</article>

<style>
  article {background:#191a1b;border:1px solid #303334;border-radius:20px;padding:14px 14px 4px;overflow-wrap:anywhere}
  header,footer,.actions {display:flex;align-items:center;justify-content:space-between;gap:8px}
  header span,time {color:#aaa;font-size:12px}
  header>span {flex:none}
  .tag,.online {color:#95e4cd}
  h3 {font-size:17px;font-weight:600;color:white}
  p {color:#c1c2c3;font-size:13px;margin-top:6px}
  summary,button {min-height:44px;cursor:pointer;align-content:center;font-size:13px}
  code {display:block;background:#101112;padding:9px;border-radius:10px;font-size:12px;user-select:all}
  .actions button {flex:1;background:#343638;border-radius:12px;font-weight:500}
  .actions .primary {background:#aaefda;color:#10271e}
  button:disabled {opacity:.45;cursor:default}
  footer {border-top:1px solid #ffffff14;margin-top:10px}
  .danger {color:#ffa8a8}
  [role=status]:not(.online),[role=alert] {color:#ffdc99}
  .log {max-height:210px;overflow:auto}
  time {display:block}
</style>
