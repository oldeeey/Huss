// The few desktop abilities the page is allowed to use.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('native', {
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  pickFile: () => ipcRenderer.invoke('pick-file'),
  savePng: (name, data) => ipcRenderer.invoke('save-png', name, data),
  pickExportFolder: () => ipcRenderer.invoke('pick-export-folder'),
  writePng: (dir, name, data) => ipcRenderer.invoke('write-png', dir, name, data),
  pickSave: (name, ext) => ipcRenderer.invoke('pick-save', name, ext),
  showFile: (file) => ipcRenderer.invoke('show-file', file),
  status: () => ipcRenderer.invoke('app-status'),
  titleBar: (colours) => ipcRenderer.send('title-bar', colours),
  // updates from GitHub Releases: { state: 'idle' | 'downloading' | 'ready', version, percent }
  update: {
    get: () => ipcRenderer.invoke('update-state'),
    install: () => ipcRenderer.invoke('update-install'),
    onState: (fn) => ipcRenderer.on('update-state', (_e, s) => fn(s)),
  },
  ae: {
    info: (game) => ipcRenderer.invoke('ae-info', game),
    check: (game, skin) => ipcRenderer.invoke('ae-check', game, skin),
    saveThumbnail: (skin, game, data) => ipcRenderer.invoke('thumb-save', skin, game, data),
    pickClip: () => ipcRenderer.invoke('ae-pick-clip'),
    prepare: (skin, game) => ipcRenderer.invoke('ae-prepare', skin, game),
    write: (name, data) => ipcRenderer.invoke('ae-write', name, data),
    send: () => ipcRenderer.invoke('ae-send'),
    result: () => ipcRenderer.invoke('ae-result'),
    open: () => ipcRenderer.invoke('ae-open'),
    show: () => ipcRenderer.invoke('ae-show'),
  },
  // Deadlock live: the running game's HUD and camera (deadlocklive.js)
  live: {
    open: () => ipcRenderer.invoke('live-open'),
    call: (name, ...args) => ipcRenderer.invoke('live-call', name, ...args),
    copyLaunch: () => ipcRenderer.invoke('live-copy-launch'),
    onTop: (on) => ipcRenderer.invoke('live-on-top', on),
    fit: (height) => ipcRenderer.invoke('live-fit', height),
    onState: (fn) => ipcRenderer.on('live-state', (_e, st) => fn(st)),
    onToast: (fn) => ipcRenderer.on('live-toast', (_e, r) => fn(r)),
  },
  pathOf: (file) => { try { return webUtils.getPathForFile(file); } catch { return null; } },
});
