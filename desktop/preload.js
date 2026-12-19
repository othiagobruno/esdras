// Ponte mínima e segura entre o Electron e o app web.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('esdrasDesktop', {
  platform: process.platform,
  isDesktop: true,
  // YouTube pela conexão deste Mac (ver ytdl.js)
  youtubeDownload: (id) => ipcRenderer.invoke('youtube:download', id),
  youtubeResolve: (url) => ipcRenderer.invoke('youtube:resolve', url),
  // separação das faixas na GPU (ver separator/)
  separator: process.argv.includes('--esdras-separator'),
  keepAwake: (on) => ipcRenderer.send('separator:busy', !!on),
});

// A barra de título fica oculta (titleBarStyle: hiddenInset). O app marca as áreas de
// arrastar com [data-drag] (ver app/src/components/DragRegion.tsx), sempre ANTES dos botões
// na ordem do documento: o Chromium dá prioridade à última área declarada, então os botões
// (no-drag) continuam clicáveis. Não use uma faixa sobreposta no fim do <body>: ela vence
// o no-drag dos botões do cabeçalho e eles param de responder ao clique.
window.addEventListener('DOMContentLoaded', () => {
  const style = document.createElement('style');
  style.textContent =
    '[data-drag]{-webkit-app-region:drag;}' +
    'button,a,input,textarea,select,[role=button],[role=link],[role=tab],[role=slider],[role=switch],[role=checkbox]{-webkit-app-region:no-drag;}';
  document.head.appendChild(style);
});
