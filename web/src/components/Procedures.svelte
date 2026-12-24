<script>
  let { data, busy, mutate } = $props();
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

<details class="rounded-xl border border-neutral-800 p-3">
  <summary>Процедурные навыки · {data.enabled ? 'включены' : 'выключены'}</summary>
  <fieldset disabled={busy}>
    <p class="my-2 text-neutral-400">Только основной чат. Вычисления выполняются на Host без модели и инструментов. Для предложения нужны две разные задачи с одинаковой поправкой сразу после ответа.</p>
    <button class="btn-ghost" onclick={()=>decide(data.enabled?'disable':'enable')}>{data.enabled?'Выключить':'Включить'}</button>
    {#if data.enabled}
      {#each data.skills as s (s.kind)}
        {@const current = s.versions.find(v=>v.id===s.active)}
        <section class="mt-3 space-y-2 border-t border-neutral-800 pt-3">
          <h3 class="font-medium">{s.kind} · {s.archived?'архив':current?'версия '+s.active:'обучение'} {s.stale?'· давно не использовался':''}</h3>
          <details class="text-neutral-400">
            <summary>Как обучить</summary>
            <p>Отправьте «{s.kind}: 3, 10, 3». Следующим сообщением в течение 30 минут отправьте «Исправь: {s.kind==='Сортировка'?'по убыванию':'среднее'}, без повторов, укажи количество».</p>
            <p>Можно показать верный результат на этом примере — «Правильно: {s.kind==='Сортировка'?'10, 3':'16'}». Неоднозначные примеры пропускаются.</p>
            <p>Чтобы предложить правило сразу, начните поправку со слов «Сохрани как навык: ». Применение всё равно требует одобрения.</p>
            <p>Доступны {s.kind==='Сортировка'?'«по возрастанию», «по убыванию»':'«медиану», «среднее», «сумму»'}, «с повторами» или «без повторов». Последнюю часть про количество можно опустить.</p>
          </details>
          <p class="text-neutral-400">Применений {s.uses} · Примеров {s.pending?s.pending.examples.length:s.signals} из 2</p>
          {#if s.pending}
            <div class="space-y-2 rounded-lg bg-neutral-900 p-3">
              <strong>{current?'Изменить процедуру':'Создать процедуру'}</strong>
              <p>Ответы № {s.pending.examples.join(', ')}</p>
              <p class="whitespace-pre-line">Для 3, 10, 3 получится {s.pending.preview}</p>
              <p class="text-neutral-400">Дополнительных разрешений нет.</p>
              {#each diff(current?.files??{},s.pending.files) as line}
                <p class:text-emerald-300={line.startsWith('+')} class:text-red-300={line.startsWith('−')}>{line}</p>
              {/each}
              <button class="btn-ghost" disabled={s.locked||s.pinned} onclick={()=>decide('approve',s.kind)}>Одобрить</button>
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
              {#if s.archived || s.active!==v.id}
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
            <button class="btn-ghost" disabled={s.locked||s.pinned} onclick={()=>decide('archive',s.kind)}>В архив</button>
          {/if}
        </section>
      {/each}
    {/if}
  </fieldset>
</details>
