// bun scripts/voice-samples.ts tests/voice-heldout.json /tmp/voice-run
// Запуск в audiobox с локальными моделями в $HOME/.secretary и ffmpeg в PATH.
// Индексы диалогов и ходов начинаются с 1. WER/CER — доли, итог взвешен по длине эталона.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function distance(a: string[], b: string[]) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(above + 1, row[j - 1] + 1, diagonal + Number(a[i - 1] !== b[j - 1]));
      diagonal = above;
    }
  }
  return row[b.length];
}

function words(text: string) {
  return text.normalize('NFC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function score(reference: string, transcript: string) {
  const a = words(reference), b = words(transcript);
  if (!a.length) throw Error('Пустой эталон');
  const chars = Array.from(a.join(''));
  const wordErrors = distance(a, b);
  const charErrors = distance(chars, Array.from(b.join('')));
  return { words: a.length, chars: chars.length, wordErrors, charErrors,
    wer: wordErrors / a.length, cer: charErrors / chars.length };
}

function run(cmd: string[], stdin?: Buffer) {
  const p = Bun.spawnSync(cmd, { stdin: stdin ?? 'ignore', stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) throw Error(`${cmd[0]} завершился с кодом ${p.exitCode}`);
  return p.stdout;
}

const sha256 = (bytes: Buffer) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

function generate(input: string, out: string) {
  if (!input || !out) throw Error('Укажите входной JSON и новый каталог результатов');
  const bytes = readFileSync(input);
  const dialogs: {text: string}[][] = JSON.parse(bytes.toString());
  if (!Array.isArray(dialogs) || !dialogs.length || !dialogs.every(d => Array.isArray(d) && d.length &&
      d.every(t => typeof t?.text === 'string' && words(t.text).length && !/[\r\n]/.test(t.text))))
    throw Error('Ожидаются непустые диалоги с однострочными репликами');
  const root = join(process.env.HOME!, '.secretary');
  const voice = 'ru_RU-dmitri-medium';
  const model = 'gigaam_v3_e2e_rnnt';
  const asr = join(root, 'asr');
  const prefix = join(asr, 'gigaam', model);
  const synth = [join(root, 'tts/piper/piper'), '-m', join(root, 'tts', voice + '.onnx'),
    '--noise_scale', '0', '--noise_w', '0', '-f', '-'];
  const recognize = [join(asr, 'sherpa-onnx-offline'), '--model-type=nemo_transducer',
    '--tokens=' + prefix + '_tokens.txt', '--encoder=' + prefix + '_encoder_int8.onnx',
    '--decoder=' + prefix + '_decoder.onnx', '--joiner=' + prefix + '_joint.onnx',
    '--num-threads=4', '--debug=false'];
  mkdirSync(out, { mode: 0o700 });
  const totals = { turns: 0, words: 0, chars: 0, wordErrors: 0, charErrors: 0 };
  const samples = dialogs.map((dialog, d) => dialog.map(({ text }, i) => {
    const wav = `d${d + 1}-t${i + 1}.wav`;
    const path = join(out, wav);
    const audio = run(synth, Buffer.from(text + '\n'));
    run(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-map_metadata', '-1', '-bitexact',
      '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', path], audio);
    const { text: transcript } = JSON.parse(run([...recognize, path]).toString());
    if (typeof transcript !== 'string') throw Error('Нет расшифровки ' + wav);
    const metrics = score(text, transcript);
    totals.turns++;
    totals.words += metrics.words;
    totals.chars += metrics.chars;
    totals.wordErrors += metrics.wordErrors;
    totals.charErrors += metrics.charErrors;
    return { wav, sha256: sha256(readFileSync(path)), reference: text, transcript, ...metrics };
  }));
  const summary = { ...totals, wer: totals.wordErrors / totals.words, cer: totals.charErrors / totals.chars };
  const result = { inputSha256: sha256(bytes), voice, model, sampleRate: 16000,
    normalization: 'NFC, нижний регистр, ё → е, слова из букв и цифр, CER без пробелов', summary, samples };
  writeFileSync(join(out, 'results.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(summary));
}

if (import.meta.main) generate(Bun.argv[2], Bun.argv[3]);
