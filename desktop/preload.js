// Ponte mínima e segura entre o Electron e o app web.
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('esdrasDesktop', {
  platform: process.platform,
  isDesktop: true,
});

// A barra de título fica oculta (titleBarStyle: hiddenInset): cria uma faixa no topo
// para arrastar a janela, sem cobrir os botões do app.
window.addEventListener('DOMContentLoaded', () => {
  const bar = document.createElement('div');
  bar.setAttribute('aria-hidden', 'true');
  bar.style.cssText =
    'position:fixed;top:0;left:0;right:0;height:52px;-webkit-app-region:drag;z-index:2147483647;pointer-events:none;';
  document.body.appendChild(bar);
  const style = document.createElement('style');
  style.textContent = 'button,a,input,textarea,[role=button],[role=link],[role=tab],[role=slider],[role=switch]{-webkit-app-region:no-drag;}';
  document.head.appendChild(style);
});
