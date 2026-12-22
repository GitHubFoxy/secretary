const choices = {
  v:[1], basis:['completed_at'], state:['done_only'],
  missing:['separate','ask'], order:['by_id','by_completion'], check:['count','count_and_ids'],
} as const;
export type Declaration = { [K in keyof typeof choices]: typeof choices[K][number] };
const fields = Object.keys(choices) as (keyof Declaration)[];

export const proposalTool = {
  name:'skill_propose',
  description:'Предложить правило только при явном выборе всех параметров в поправке владельца.',
  inputSchema:{
    type:'object', additionalProperties:false, required:['auto'],
    properties:{auto:{
      type:'object', additionalProperties:false, required:fields,
      properties:Object.fromEntries(fields.map(key => [key, {type:key === 'v' ? 'integer' : 'string', enum:choices[key]}])),
    }},
  },
};

function valid(value: unknown): value is Declaration {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every(key => Object.hasOwn(value,key) && choices[key].some(code => code === Reflect.get(value,key)));
}

function words(text: string) {
  return text.toLowerCase().replaceAll('ё','е').match(/[\p{L}\p{N}]+/gu) ?? [];
}

const required = ['только готовые', 'по дате завершения'];

export function correction(text: string) {
  if ([...text].length > 300 || !/^\p{L}[\p{L} ,.!?;:—–-]*$/u.test(text)) return false;
  const [verb, ...rest] = words(text);
  const body = ' ' + rest.join(' ') + ' ';
  return ['исправь','считай','учитывай','проверяй'].includes(verb) &&
    required.every(phrase => body.includes(' ' + phrase + ' '));
}

// Verify the model's choices. Never infer a missing field from the user's text.
function matches(text: string, auto: Declaration) {
  if (!correction(text)) return false;
  const remaining = [
    ...required,
    auto.missing === 'ask' ? 'без даты уточняй' : 'без даты отдельно',
    auto.order === 'by_id' ? 'по номеру' : 'по времени завершения',
    auto.check === 'count' ? 'проверь количество' : 'сверь номера и количество',
  ].map(phrase => phrase.split(' ')).sort((a,b) => b.length - a.length);
  const tokens = words(text).slice(1);
  while (tokens.length) {
    const index = remaining.findIndex(phrase => phrase.every((word,i) => tokens[i] === word));
    if (index < 0) return false;
    tokens.splice(0,remaining.splice(index,1)[0].length);
    if (tokens[0] === 'и' && tokens.length > 1) tokens.shift();
  }
  return !remaining.length;
}

export class Proposal {
  private candidate?: Declaration;
  private conflict = false;

  constructor(private text: string) {}

  submit(args: unknown) {
    if (!args || typeof args !== 'object' || Object.keys(args).length !== 1 || !Object.hasOwn(args,'auto'))
      throw new Error('Допустимо только поле auto');
    const auto: unknown = Reflect.get(args,'auto');
    if (!valid(auto)) throw new Error('Неверная декларация auto');
    if (this.candidate && fields.some(key => this.candidate![key] !== auto[key])) this.conflict = true;
    if (!matches(this.text,auto)) this.conflict = true;
    if (this.conflict) throw new Error('Предложение противоречит поправке или другому кандидату');
    this.candidate = {...auto};
    return {accepted:true};
  }

  result() { return this.conflict ? undefined : this.candidate; }
}
