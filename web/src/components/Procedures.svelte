<script>
  let { data, busy, mutate, expanded = false } = $props();
  function decide(action, kind, version = 0) {
    mutate({ type:'procedureDecision', action, kind, version, revision:data.revision });
  }
  function diff(before, after) {
    const lines = [];
    for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[path] === after[path]) continue;
      const left = before[path]?.split('\n') ?? [];
      const right = after[path]?.split('\n') ?? [];
      lines.push(path, ...left.filter(x=>!right.includes(x)).map(x=>'− '+x),
        ...right.filter(x=>!left.includes(x)).map(x=>'+ '+x));
    }
    return lines;
  }
</script>

<details open={expanded} class="[overflow-wrap:anywhere] rounded-xl border border-neutral-800 p-3">
  <summary>Процедурные навыки · {data.enabled ? 'включены' : 'выключены'}</summary>
  <fieldset class="min-w-0" disabled={busy}>
    {#if data.ownerOnly}
      <p class="my-2 text-neutral-400">Только основной чат Codex. Host готовит черновик из вашей поправки без вызова модели. В подходящем ходе Codex увидит правило в описании инструмента проверки статуса. В текст сообщения оно не добавляется. Модель может отразить его в ответе.</p>
    {:else}
    <p class="my-2 text-neutral-400">Только основной чат. Модель получает задачу без истории и инструментов. Для разбора передаются проверенные примеры и ваша поправка.</p>
    {/if}
    {#if !data.available}<p class="text-amber-300">Нет проверенного изолированного адаптера для этой модели.</p>{/if}
    <button class="btn-ghost" disabled={!data.enabled&&!data.available} onclick={()=>decide(data.enabled?'disable':'enable')}>{data.enabled?'Выключить':'Включить'}</button>
    {#if data.enabled}
      {@const candidates = data.skills.filter(s=>s.archiveCandidate)}
      {#if !data.ownerOnly}
      <p class="my-2 text-neutral-400">Разборов за сутки {data.reviews} из 8 · до 30 секунд и 2048 выходных токенов на запрос</p>
      {#each data.usage as row}
        <p class="text-neutral-400">{row.purpose==='review'?'Разбор':row.purpose==='task'?'Задачи':row.purpose==='select'?'Выбор':'Консолидация'} · {row.calls} выз. · {row.input??'—'} вх. / {row.output??'—'} исх. токенов · до {row.ms} мс</p>
      {/each}
      {/if}
      <details class="my-3">
        <summary>Как обучить</summary>
        {#if data.ownerOnly}
          <p>Напишите «Подготовь письмо о встрече». После успешного ответа в течение 30 минут отправьте «Исправь: Начни с просьбы и объясни причину». Повторите на другом примере с тем же началом и той же поправкой. Для одного примера используйте «Сохрани как навык: правило».</p>
          <p>Подходят прямые текстовые задачи без вложений и приватной памяти. Первые два слова длиной от трёх букв задают класс. Для точного вызова назовите класс в поправке, например «Исправь «письма»: Начни с просьбы», затем пишите «Письма: задача».</p>
          <p>Укажите полное новое правило до 220 знаков, без личных данных и команд. Оно заменит прежнее только после проверки и одобрения. Откат меняет будущие запросы.</p>
        {:else}
        <p>Для другой формулировки напишите «По навыку: попроси проверить макет». Модель получит задачу и названия одобренных навыков, затем выполнит задачу с выбранной инструкцией.</p>
        <p>Напишите «Процедура: название класса», затем с новой строки опишите задачу. Следующим сообщением в течение 30 минут отправьте «Исправь: правило» или «Подтверждаю: что сработало». Повторите на другом примере с тем же правилом.</p>
        <p>После обычного ответа без приватной памяти укажите класс прямо в поправке, например «Исправь «редактура писем»: начни с просьбы». Так вы разрешаете передать задачу и ответ изолированной модели.</p>
        <p>«Сохрани как навык: правило» запрашивает черновик по одному примеру. Для применения нужно одобрение. После этого достаточно написать название класса, двоеточие и задачу.</p>
        {/if}
      </details>
      <details class="my-3">
        <summary>Проверить редко используемые навыки</summary>
        <p>Предпросмотр без записи. Отметка через {data.staleDays} дн., предложение архива через {data.archiveDays} дн. Автоматический запуск отключён.</p>
        <label>Дней до отметки <input type="number" class="field" min="1" max="3650" value={data.staleDays} onchange={event=>decide('threshold',undefined,Number(event.currentTarget.value))} /></label>
        {#each candidates as candidate}<p>{candidate.kind}</p>{:else}<p>Нет кандидатов</p>{/each}
        {#if candidates.length}
          <button class="btn-ghost" onclick={()=>decide('curate')}>Архивировать перечисленные</button>
        {/if}
        {#if data.undo}<button class="btn-ghost" onclick={()=>decide('undoCurate')}>Отменить архивирование</button>{/if}
      </details>
      {#each data.skills as s (s.kind)}
        {@const current = s.versions.find(v=>v.id===s.active)}
        <section class="mt-3 space-y-2 border-t border-neutral-800 pt-3">
          <h3 class="font-medium">{s.kind} · {s.archived?'архив':current?'версия '+s.active:'обучение'} {s.stale?'· давно не использовался':''}</h3>
          {#if current?.otherSettings}<p>Правило не применяется с текущими настройками модели.</p>{/if}
          {#if current?.automatic && !s.archived && !current.otherSettings}<p>Автоматически по первым двум словам «{s.kind}».</p>{/if}
          <p class="text-neutral-400">Применений {s.uses} · Примеров {s.pending?s.pending.examples.length:s.signals} из 2</p>
          {#if s.pending}
            <div class="space-y-2 rounded-lg bg-neutral-900 p-3">
              <strong>{current?'Изменить процедуру':'Создать процедуру'}</strong>
              {#if s.pending.ownerOnly}
                <p>Codex получит название класса и одобренное правило в описании procedure_status. Задача сохранит доступ к обычным инструментам. Проверьте текст и область применения.</p>
                {#if !s.pending.automatic}<p>Вызов по началу «{s.kind}: ».</p>{/if}
              {/if}
              {#if s.pending.automatic}<p>Применять автоматически к задачам, начинающимся со слов «{s.kind}».</p>{/if}
              <p>Ответы № {s.pending.examples.join(', ')}</p>
              <p>Основание — «{s.pending.source}»</p>
              <p class="text-xs text-neutral-400">Версия для сравнения · {current?.id ?? 'новый навык'}</p>
              <p class="text-neutral-400">Дополнительных разрешений нет.</p>
              {#each diff(current?.files??{},s.pending.files) as line}
                <p class:text-emerald-300={line.startsWith('+')} class:text-red-300={line.startsWith('−')}>{line}</p>
              {/each}
              <button class="btn-ghost" disabled={s.locked||s.pinned||s.pending.otherSettings} onclick={()=>decide('approve',s.kind)}>Одобрить</button>
              <button class="btn-ghost" disabled={s.locked} onclick={()=>decide('reject',s.kind)}>Отклонить</button>
            </div>
          {/if}
          {#each s.versions.toReversed() as v}
            <details>
              <summary>Версия {v.id} · {new Date(v.at).toLocaleDateString()}</summary>
              {#each Object.entries(v.files) as [path,body]}
                <p class="my-2 text-neutral-400">{path}</p>
                <p class="whitespace-pre-line">{body}</p>
              {/each}
              <p class="my-2 text-xs text-neutral-400">{v.hash}</p>
              {#if v.withdrawn}<p>Версия отозвана при изменении памяти.</p>
              {:else if v.otherSettings}<p>Другие настройки модели.</p>
              {:else if s.archived || s.active!==v.id}
                <button class="btn-ghost" disabled={s.locked||s.pinned} onclick={()=>decide('restore',s.kind,v.id)}>Восстановить версию {v.id}</button>
              {/if}
            </details>
          {/each}
          <button class="btn-ghost" onclick={()=>decide(s.locked?'unlock':'lock',s.kind)}>{s.locked?'Снять защиту':'Защитить'}</button>
          <button class="btn-ghost" disabled={s.locked} onclick={()=>decide(s.pinned?'unpin':'pin',s.kind)}>{s.pinned?'Открепить':'Закрепить'}</button>
          {#if s.blocked}
            <button class="btn-ghost" disabled={s.locked} onclick={()=>decide('unblock',s.kind)}>Разрешить отклонённые предложения ({s.blocked})</button>
          {/if}
          {#if current && !s.archived}
            {#if !data.ownerOnly && !current.ownerOnly}<button class="btn-ghost" disabled={!data.available||s.locked||s.pinned||s.pending||s.signals} onclick={()=>decide('consolidate',s.kind)}>Предложить сокращение через модель</button>{/if}
            <button class="btn-ghost" disabled={s.locked||s.pinned} onclick={()=>decide('archive',s.kind)}>В архив</button>
          {/if}
        </section>
      {/each}
    {/if}
  </fieldset>
</details>
