'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('summonAPI', {
  submit: (n) => ipcRenderer.send('summon:submit', n),
  cancel: () => ipcRenderer.send('summon:cancel'),
  ready: () => ipcRenderer.send('summon:info-request'),
  onInfo: (cb) => ipcRenderer.on('summon:info', (_e, info) => cb(info)),
});
