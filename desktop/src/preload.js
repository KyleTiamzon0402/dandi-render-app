// Minimal bridge, exposed ONLY to our own file:// splash page.
// The dashboard (http origin) gets no Node/Electron access at all.
const { contextBridge, ipcRenderer } = require('electron');

if (window.location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('dandiShell', {
    action: (name) => ipcRenderer.send('shell-action', String(name)),
    onState: (cb) => ipcRenderer.on('shell-state', (_e, state) => cb(state)),
  });
}
