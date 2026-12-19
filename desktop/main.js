// Esdras para Mac — janela Electron que carrega o build web do app Expo.
const { app, BrowserWindow, ipcMain, Menu, nativeTheme, net, powerSaveBlocker, protocol, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const { YtDl } = require('./ytdl.js');

const WEB_DIR = path.join(__dirname, 'web');
const SEPARATOR_DIR = path.join(__dirname, 'separator');
const hasSeparator = fs.existsSync(path.join(SEPARATOR_DIR, 'model.onnx'));
const SCHEME = 'app';
const HOST = 'esdras';

// Protocolo próprio (app://esdras/...) para servir os arquivos com rotas de SPA,
// fetch/stream e origem segura (necessário para áudio e localStorage).
protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);

function resolveFile(urlPath) {
  const clean = decodeURIComponent(urlPath.split('?')[0]).replace(/^\/+/, '');
  if (clean.startsWith('separator/')) {
    const file = path.normalize(path.join(__dirname, clean));
    return file.startsWith(SEPARATOR_DIR + path.sep) && fs.existsSync(file) ? file : null;
  }
  const target = path.normalize(path.join(WEB_DIR, clean));
  if (!target.startsWith(WEB_DIR)) return null; // impede sair da pasta
  if (clean && fs.existsSync(target) && fs.statSync(target).isFile()) return target;
  return path.join(WEB_DIR, 'index.html'); // rotas do expo-router caem no index
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 900,
    minHeight: 620,
    title: 'Esdras',
    // vidro nativo do macOS atrás da barra lateral (o conteúdo principal é opaco)
    vibrancy: 'sidebar',
    visualEffectState: 'active',
    backgroundColor: '#00000000',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // com a janela escondida a separação continua, e o prazo com o servidor é renovado na hora certa
      backgroundThrottling: false,
      additionalArguments: hasSeparator ? ['--esdras-separator'] : [],
    },
  });

  win.once('ready-to-show', () => win.show());

  // links externos abrem no navegador padrão
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`${SCHEME}://`)) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  win.loadURL(`${SCHEME}://${HOST}/`);
  return win;
}

// Downloads do YouTube pedidos pelo app web. Só a nossa própria página pode pedir.
function handleYouTube() {
  const ytdl = new YtDl(path.join(app.getPath('userData'), 'ytdl'), process.execPath);
  const guard = (fn) => (event, arg) => {
    if (!event.senderFrame?.url.startsWith(`${SCHEME}://${HOST}/`)) throw new Error('origem não permitida');
    return fn(arg);
  };
  ipcMain.handle('youtube:download', guard((id) => ytdl.download(id)));
  ipcMain.handle('youtube:resolve', guard((url) => ytdl.resolve(url)));
  app.on('before-quit', () => ytdl.stop());
}

// Enquanto uma música é separada, o macOS não põe o app para dormir (a tela pode apagar).
function handleSeparator() {
  let blocker = null;
  const watched = new WeakSet();
  const set = (on) => {
    if (on && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
    if (!on && blocker !== null) {
      powerSaveBlocker.stop(blocker);
      blocker = null;
    }
  };
  ipcMain.on('separator:busy', (event, on) => {
    if (!event.senderFrame?.url.startsWith(`${SCHEME}://${HOST}/`)) return;
    set(on === true);
    if (watched.has(event.sender)) return;
    watched.add(event.sender);
    // janela fechada ou recarregada no meio: ninguém mais vai avisar que acabou
    event.sender.on('destroyed', () => set(false));
    event.sender.on('did-start-loading', () => set(false));
  });
}

function buildMenu() {
  const template = [
    { role: 'appMenu' },
    { role: 'editMenu' },
    {
      label: 'Visualizar',
      submenu: [{ role: 'reload', label: 'Recarregar' }, { role: 'togglefullscreen', label: 'Tela cheia' }, { type: 'separator' }, { role: 'toggleDevTools', label: 'Ferramentas do desenvolvedor' }],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  // app sempre escuro: o vidro da barra lateral (vibrancy) segue o tema da janela
  nativeTheme.themeSource = 'dark';
  protocol.handle(SCHEME, (request) => {
    const { pathname } = new URL(request.url);
    const file = resolveFile(pathname);
    if (!file) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });

  // Downloads (faixas e mix exportado): o Electron abre o diálogo "Salvar como".
  app.on('web-contents-created', (_e, contents) => {
    contents.session.on('will-download', (_ev, item) => {
      item.setSaveDialogOptions({ title: 'Salvar áudio', defaultPath: item.getFilename() });
    });
  });

  buildMenu();
  handleYouTube();
  handleSeparator();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
