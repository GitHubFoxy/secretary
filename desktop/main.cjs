const { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, shell, dialog } = require('electron');
const { spawn } = require('node:child_process');
const { existsSync, readFileSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { join, delimiter, dirname } = require('node:path');
const { homedir } = require('node:os');
const { createInterface } = require('node:readline');

require('electron').nativeTheme.themeSource = 'dark';
const root = join(process.resourcesPath, 'runtime');
const config = join(homedir(), '.secretary', 'node.json');
const mac = process.platform === 'darwin';
const harnesses = join(homedir(), '.secretary', 'desktop-harnesses');
const firstRun = join(app.getPath('userData'), 'access-intro');
let accessWindow;
function accessSetup() {
  if (accessWindow) return accessWindow.focus();
  accessWindow = new BrowserWindow({backgroundColor:'#0a0a0a',width:540,height:580,
    webPreferences:{preload:join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true}});
  accessWindow.on('closed',()=>{ accessWindow = undefined; });
  accessWindow.loadFile('access.html').then(()=>writeFileSync(firstRun, 'seen'));
}

ipcMain.handle('mac-access', (event, action)=>{
  if (!mac || event.sender !== accessWindow?.webContents) return;
  const {systemPreferences} = require('electron');
  if (action === 'status') return {
    access:systemPreferences.isTrustedAccessibilityClient(false),
    screen:systemPreferences.getMediaAccessStatus('screen') === 'granted',
  };
  if (action === 'done') {
    return accessWindow.close();
  }
  if (action === 'show') return shell.showItemInFolder(dirname(dirname(dirname(process.execPath))));
  const pane = new Map([['disk','AllFiles'],['access','Accessibility'],['screen','ScreenCapture']]).get(action);
  if (pane) return shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_'+pane);
});

const linux = process.platform === 'linux';
const autostart = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'autostart', 'secretary-node.desktop');
let tray, window, agent, quitting = false, status = 'Нет подключения';

function login(enabled) {
  if (!linux) {
    if (enabled !== undefined) app.setLoginItemSettings({openAtLogin: enabled});
    return app.getLoginItemSettings().openAtLogin;
  }
  if (enabled === false) rmSync(autostart, {force:true});
  if (enabled === true) {
    const path = process.env.APPIMAGE;
    if (!path || /[\r\n]/.test(path)) throw Error('Запустите Secretary.AppImage из постоянной папки.');
    const exec = path.replaceAll('%','%%').replace(/["$`\\]/g,'\\$&').replaceAll('\\','\\\\');
    mkdirSync(dirname(autostart), {recursive:true});
    writeFileSync(autostart, '[Desktop Entry]\nType=Application\nName=Secretary\nExec="'+exec+'"\n');
  }
  return existsSync(autostart);
}

function launch(args, input) {
  const env = {...process.env};
  if (!env.SECRETARY_HARNESSES && existsSync(harnesses))
    env.SECRETARY_HARNESSES = readFileSync(harnesses,'utf8').trim();
  if (process.platform !== 'win32') {
    env.PATH = [env.PATH, '/opt/homebrew/bin', '/usr/local/bin', join(homedir(),'.local/bin'),
      join(homedir(),'.bun/bin'), '/Applications/Codex.app/Contents/Resources'].filter(Boolean).join(delimiter);
    delete env.LD_LIBRARY_PATH;
  }
  const proc = spawn(join(root, process.platform === 'win32' ? 'bun.exe' : 'bun'),
    ['--no-env-file', join(root,'server','node-agent.ts'), ...args],
    {cwd:homedir(), windowsHide:true, env});
  proc.stdin.on('error', () => {});
  if (input !== undefined) proc.stdin.end(input);
  return proc;
}

function machines() {
  const url = new URL(JSON.parse(readFileSync(config,'utf8')).host);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))
    shell.openExternal(url.origin + '/#machines');
}

function menu() {
  tray.setToolTip('Секретарь · ' + status);
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:status, enabled:false},
    ...(existsSync(config) ? [
      {label:'Машины и фоновая работа…', click:machines},
      ...(!agent ? [{label:'Повторить подключение', click:start}] : []),
    ] : []),
    ...(!agent ? [{label:'Подключить компьютер…', click:pairWindow}] : []),
    ...(mac ? [{label:'Разрешения macOS…',click:accessSetup}] : []),
    {type:'separator'},
    {label:'Запускать при входе',type:'checkbox',checked:login(),click:item=>{
      try { login(item.checked); } catch (error) { dialog.showErrorBox('Автозапуск',error.message); }
      menu();
    }},
    {label:'Выйти',click:()=>app.quit()},
  ]));
}

function start() {
  if (agent) return;
  status = 'Подключение…';
  agent = launch(['desktop']);
  menu();
  let error;
  agent.on('error', e => { error = e.message; });
  agent.stderr.on('data', data => { error = data.toString().trim().slice(-300); });
  createInterface({input:agent.stdout}).on('line', line=>{
    if (line === 'online' || line === 'offline') {
      status = line === 'online' ? 'Подключено' : 'Нет связи с сервером';
      menu();
    }
  });
  agent.once('close', ()=>{
    agent = undefined;
    if (quitting) return app.quit();
    status = error || 'Подключение остановлено';
    menu();
  });
}

function pairWindow() {
  if (window) return window.focus();
  window = new BrowserWindow({backgroundColor:'#0a0a0a',width:440,height:525,autoHideMenuBar:true,
    webPreferences:{preload:join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true}});
  window.on('closed',()=>{ window = undefined; });
  window.loadFile('pair.html');
}

ipcMain.handle('pair', async (event,host,code)=>{
  if (event.sender !== window?.webContents || agent || !code) return 'Проверьте код подключения';
  const replace = existsSync(config);
  if (replace && dialog.showMessageBoxSync(window,{message:'Заменить текущее подключение?',buttons:['Отмена','Заменить']}) !== 1)
    return '';
  const child = launch(['pair',host,...(replace ? ['--replace'] : [])],code);
  let error;
  child.stdout.resume();
  child.stderr.on('data',data=>{ error = data.toString().trim(); });
  child.on('error',e=>{ error = e.message; });
  const result = await new Promise(resolve=>child.once('close',resolve));
  if (result !== 0) return error || 'Не удалось подключиться';
  try { login(true); } catch (e) { dialog.showErrorBox('Автозапуск',e.message); }
  window?.close();
  start();
  if (mac) accessSetup();
  return '';
});

app.on('window-all-closed',()=>{});
app.on('before-quit',event=>{
  if (!agent) return;
  event.preventDefault();
  quitting = true;
  agent.stdin.end();
});
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance',()=>agent ? machines() : pairWindow());
  app.whenReady().then(()=>{
    app.dock?.hide();
    const icon = nativeImage.createFromPath(join(root,'icon.png'));
    tray = new Tray(icon.resize({width:process.platform === 'darwin' ? 18 : 24}));
    menu();
    if (existsSync(config)) {
      if (mac && !existsSync(firstRun)) {
        try { if (!login()) login(true); } catch (e) { dialog.showErrorBox('Автозапуск',e.message); }
        accessSetup();
      }
      start();
    }
    else pairWindow();
  });
}
