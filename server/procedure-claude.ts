import { existsSync, realpathSync, statSync, readFileSync } from 'node:fs';
import type { IsolatedProcedure } from './harness';

// Only a local, explicitly provisioned Messages endpoint can be mounted in this namespace.
// No API key, host profile, shared home, MCP socket or working tree crosses the boundary.
const relay = `
const {text,systemPrompt,model}=JSON.parse(await Bun.stdin.text());
let used = false;
const server = Bun.serve({ hostname:'127.0.0.1', port:0, async fetch(req) {
  if (used || req.method!=='POST' || new URL(req.url).pathname!=='/v1/messages') return new Response(null,{status:403});
  used=true;
  const body=await req.json();
  const [user,extra,...others]=body.messages;
  if (body.tools?.length || others.length || (extra && (extra.role!=='system'||extra.content.length)) ||
      user.role!=='user' || user.content.length!==1 || user.content[0].text!==text ||
      body.system.length!==3 || !body.system[0]?.text?.startsWith('x-anthropic-billing-header: ') ||
      body.system[1]?.text!=="You are a Claude agent, built on Anthropic's Claude Agent SDK." ||
      body.system.at(-1)?.text!==systemPrompt || !body.stream) return new Response(null,{status:403});
  const payload={model:body.model,stream:true,max_tokens:2048,tools:[],system:body.system.at(-1).text,
    messages:[{role:'user',content:user.content[0].text}]};
  return fetch('http://localhost/v1/messages',{unix:'/model',method:'POST',redirect:'error',
    headers:{'content-type':'application/json','anthropic-version':'2023-06-01'},body:JSON.stringify(payload)});
}});
const child = Bun.spawn(['/claude','-p','--bare','--tools','','--disable-slash-commands','--strict-mcp-config',
 '--no-session-persistence','--max-turns','1','--output-format','json','--model',model,
 '--system-prompt',systemPrompt],{env:{HOME:'/home',PATH:'/empty',ANTHROPIC_API_KEY:'local',
 ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.port,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},
 stdin:new Blob([text]),stdout:'inherit',stderr:'ignore'});
process.exit(await child.exited);
`;

export function isolatedClaude(socket: string): IsolatedProcedure | undefined {
  const cli = Bun.which('claude');
  if (!cli || process.platform !== 'linux' || process.arch !== 'x64' || !Bun.which('bwrap')) return;
  if (!socket.startsWith('/') || !existsSync(socket) || !statSync(socket).isSocket()) return;
  const binary = realpathSync(cli);
  const identity = statSync(binary);
  // Only enable the Linux build exercised against the loopback fixture.
  if (
    new Bun.CryptoHasher('sha256').update(readFileSync(binary)).digest('hex') !==
    'b76dfbed1b73751a5485bb8d44ea15325854909ac82010a77143b6210c220d06'
  )
    return;
  const libs = ['libc.so.6', 'libm.so.6', 'libpthread.so.0', 'libdl.so.2', 'librt.so.1'];
  return async ({ model, systemPrompt, text, signal }) => {
    const now = statSync(binary);
    if (signal.aborted || now.ino !== identity.ino || now.ctimeMs !== identity.ctimeMs || !statSync(socket).isSocket())
      throw Error('Нет локальной модели');
    const child = Bun.spawn(
      [
        '/usr/bin/bwrap',
        '--unshare-all',
        '--die-with-parent',
        '--new-session',
        '--clearenv',
        '--ro-bind',
        binary,
        '/claude',
        '--ro-bind',
        process.execPath,
        '/bun',
        '--ro-bind',
        socket,
        '/model',
        '--ro-bind',
        '/lib64/ld-linux-x86-64.so.2',
        '/lib64/ld-linux-x86-64.so.2',
        ...libs.flatMap((name) => ['--ro-bind', '/usr/lib/' + name, '/usr/lib/' + name]),
        '--symlink',
        'usr/lib',
        '/lib',
        '--proc',
        '/proc',
        '--dev',
        '/dev',
        '--tmpfs',
        '/tmp',
        '--tmpfs',
        '/home',
        '--dir',
        '/empty',
        '--chdir',
        '/home',
        '/bun',
        '-e',
        relay,
      ],
      { env: {}, stdin: new Blob([JSON.stringify({ model, text, systemPrompt })]), stdout: 'pipe', stderr: 'ignore' },
    );
    const stop = () => child.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    try {
      const data = await new Response(child.stdout).text();
      if ((await child.exited) || signal.aborted || data.length > 65536) throw Error('Изолированный ход недоступен');
      const result = JSON.parse(data);
      if (result.is_error || result.num_turns !== 1 || typeof result.result !== 'string') throw Error('Нет ответа');
      const { input_tokens: input, output_tokens: output } = result.usage;
      if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0 || output > 2048)
        throw Error('Лимит токенов');
      return { text: result.result, input, output };
    } finally {
      signal.removeEventListener('abort', stop);
    }
  };
}
