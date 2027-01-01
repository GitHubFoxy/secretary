const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('secretary', {
  pair: (host, code) => ipcRenderer.invoke('pair', host, code),
  access: action => ipcRenderer.invoke("mac-access", action),
});
