// Navigation only. Never interpret a quoted fragment or the body of a note as a command.
export function ownerShortcut(text: string) {
  const command = text.trim().toLowerCase().replace(/[.!?]+$/, '').replace(/[ \t]+/g, ' ');
  if (/^(открой|покажи) (мои )?заметки$/.test(command))
    return {destination:'notes', label:'Открыть заметки'};
  if (/^(открой|покажи) (мои )?(расписани[ея]|напоминания)$/.test(command))
    return {destination:'schedules', label:'Открыть напоминания'};
  if (/^(открой|покажи) (список чатов|чаты)$/.test(command))
    return {destination:'chats', label:'Открыть чаты'};
  if (/^(открой настройки (звонка|звонков|голоса)|(смени|измени|поменяй) (голос|модель звонка))$/.test(command))
    return {destination:'calls', label:'Выбрать модель и голос'};
  if (/^(открой настройки чата|(смени|измени|поменяй) модель чата)$/.test(command))
    return {destination:'chat', label:'Настроить модель чата'};
}
