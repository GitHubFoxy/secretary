import { realtimeModel, realtimeKey, realtimeAvailable, openRealtime } from './realtime-asr';
import { access, constants, mkdtemp, rm } from 'node:fs/promises';
import { availableParallelism, tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

const folder = join(homedir(), '.secretary', 'asr');
const settingsFile = join(homedir(), '.secretary', 'voice-model');
const localSettingsFile = settingsFile + '-local';
const models = {
  // GigaAM v3 RNNT is a NeMo transducer. Unknown types trigger a second encoder load in sherpa-onnx.
  gigaam: { files: ['gigaam_v3_e2e_rnnt_tokens.txt', 'gigaam_v3_e2e_rnnt_encoder_int8.onnx', 'gigaam_v3_e2e_rnnt_decoder.onnx', 'gigaam_v3_e2e_rnnt_joint.onnx'], args: ['--model-type=nemo_transducer'] },
  parakeet: { files: ['tokens.txt', 'encoder.onnx', 'decoder.onnx', 'joiner.onnx'], args: [] },
};
type LocalModel = keyof typeof models;
type VoiceModel = LocalModel | typeof realtimeModel;

function validate(value: string): asserts value is VoiceModel {
  if (value !== realtimeModel && !Object.hasOwn(models, value)) throw new Error('Неизвестная модель распознавания речи');
}

export async function voiceModel(): Promise<VoiceModel> {
  const file = Bun.file(settingsFile);
  if (!await file.exists()) return 'gigaam';
  const value = await file.text();
  validate(value);
  return value;
}

async function installed(name: LocalModel) {
  try {
    await access(join(folder, 'sherpa-onnx-offline'), constants.X_OK);
    await Promise.all(models[name].files.map(file => access(join(folder, name, file), constants.R_OK)));
    return true;
  } catch { return false; }
}

export async function voiceOptions() {
  const options: {id:string; label:string; available:boolean}[] = await Promise.all((Object.keys(models) as LocalModel[]).map(async id => ({
    id, label: id === 'gigaam' ? 'GigaAM v3' : 'Parakeet', available: await installed(id),
  })));
  const selected = await voiceModel();
  if (realtimeKey() || selected === realtimeModel)
    options.push({id:realtimeModel, label:'OpenAI Realtime (облако)', available:await realtimeAvailable()});
  return {selected, options};
}

export async function setVoiceModel(value: string) {
  validate(value);
  if (!await (value === realtimeModel ? realtimeAvailable() : installed(value))) throw new Error('Модель распознавания недоступна');
  if (value === realtimeModel) {
    const previousModel = await voiceModel();
    if (previousModel !== realtimeModel) await Bun.write(localSettingsFile, previousModel);
  }
  await Bun.write(settingsFile, value);
}
let previous = Promise.resolve();

export function transcribe(wav: Uint8Array): Promise<string> {
  const work = previous.then(() => recognize(wav));
  previous = work.then(() => {}, () => {});
  return work;
}

async function localModel(): Promise<LocalModel> {
  const selected = await voiceModel();
  if (selected !== realtimeModel) return selected;
  const file = Bun.file(localSettingsFile);
  const preferred = await file.exists() ? await file.text() : 'gigaam';
  validate(preferred);
  if (preferred !== realtimeModel && await installed(preferred)) return preferred;
  return preferred === 'parakeet' ? 'gigaam' : 'parakeet';
}

async function recognize(wav: Uint8Array): Promise<string> {
  if (wav.length < 44 || Buffer.from(wav.subarray(0, 4)).toString() !== 'RIFF' || Buffer.from(wav.subarray(8, 12)).toString() !== 'WAVE') throw new Error('Некорректный WAV');
  const dir = await mkdtemp(join(tmpdir(), 'secretary-voice-'));
  try {
    const file = join(dir, 'voice.wav');
    await Bun.write(file, wav);
    const name = await localModel();
    const model = models[name];
    const paths = model.files.map(file => join(folder, name, file));
    if (!await installed(name)) throw new Error(`Модель ${name} не установлена. Запустите bash ~/.secretary/current/scripts/install-voice.sh`);
    const process = Bun.spawn([join(folder, 'sherpa-onnx-offline'), ...paths.map((path, i) => `--${['tokens', 'encoder', 'decoder', 'joiner'][i]}=${path}`), ...model.args, `--num-threads=${Math.min(4, availableParallelism())}`, '--debug=false', file], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, status] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
    if (status !== 0) throw new Error(stderr.trim() || 'Ошибка sherpa-onnx');
    return JSON.parse(stdout.trim()).text?.trim() ?? '';
  } finally { await rm(dir, {recursive:true, force:true}); }
}

type StreamCommand = {callId:string; streamId:string; action:string; audio?:string};
type Turn = {callId:string; streamId:string; stream?:ReturnType<typeof openRealtime>};

// One instance per Secretary socket. Check calls.requireActive before dispatch.
export class StreamAsr {
  private current?: Turn;

  stop() {
    this.current?.stream?.stop();
    this.current = undefined;
  }

  async handle({callId, streamId, action, audio}: StreamCommand) {
    if (typeof streamId !== 'string' || !streamId || streamId.length > 64) throw new Error('Некорректный streamId');
    if (action === 'start') {
      this.stop();
      const turn: Turn = {callId, streamId};
      this.current = turn;
      try {
        const key = realtimeKey();
        if (key && await voiceModel() === realtimeModel && this.current === turn) {
          turn.stream = openRealtime(key);
          await turn.stream.ready;
          if (this.current === turn) return;
        }
      } catch {
        // Never forward provider or WebSocket diagnostics to the client.
      }
      if (this.current === turn) this.stop();
      throw new Error('Потоковое распознавание недоступно');
    }
    const turn = this.current;
    if (!turn || turn.callId !== callId || turn.streamId !== streamId) throw new Error('Запись не активна');
    if (action === 'stop') return this.stop();
    if (!turn.stream) throw new Error('Поток не готов');
    try {
      if (action === 'audio') return turn.stream.audio(audio);
      if (action !== 'commit') throw new Error('Неизвестная команда распознавания');
      const text = await turn.stream.commit();
      if (this.current !== turn) throw new Error('Запись отменена');
      this.stop();
      return {text};
    } catch (error) {
      if (this.current === turn) this.stop();
      throw error;
    }
  }
}
