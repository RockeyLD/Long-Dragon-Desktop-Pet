'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petAPI', {
  ready: () => ipcRenderer.send('pet:ready'),
  setIgnoreMouse: (ignore) => ipcRenderer.send('pet:set-ignore', ignore),
  dragStart: () => ipcRenderer.send('pet:drag-start'),
  dragStop: () => ipcRenderer.send('pet:drag-stop'),
  poke: () => ipcRenderer.send('pet:poke'),
  savePosition: () => ipcRenderer.send('pet:save-position'),
  openContextMenu: () => ipcRenderer.send('pet:context-menu'),
  quit: () => ipcRenderer.send('pet:quit'),

  onConfig: (cb) => ipcRenderer.on('pet:config', (_e, cfg) => cb(cfg)),
  onMotion: (cb) => ipcRenderer.on('pet:motion', (_e, m) => cb(m)),
  onFireFrame: (cb) => ipcRenderer.on('pet:fire-frame', (_e, fr) => cb(fr)),
  onLanded: (cb) => ipcRenderer.on('pet:landed', () => cb()),
  onDragEnd: (cb) => ipcRenderer.on('pet:drag-end', () => cb()),
});
