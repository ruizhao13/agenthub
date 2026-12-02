import { app, BrowserWindow, nativeTheme, shell } from 'electron'
import { join } from 'path'
import { registerIpcHandlers, type CoreServices } from './ipc'
import { dropInheritedClaudeSession } from './services/inheritedEnv'

// Before anything starts a process: AgentHub's turns must not run as part of the Claude session
// that happened to open AgentHub
const droppedEnv = dropInheritedClaudeSession()
if (droppedEnv.length > 0) {
  console.log(`[AgentHub] Ignoring ${droppedEnv.length} variables inherited from a Claude Code session`)
}

let services: CoreServices | null = null

function createMainWindow(): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1020,
    minHeight: 640,
    show: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 15 },
    // Match the renderer's canvas so a dark-mode launch doesn't flash white
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#191918' : '#FAF9F5',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url).catch(() => {})
    return { action: 'deny' }
  })

  // A link clicked inside the app (e.g. in a Claude reply) must open in the browser, never replace the app UI
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url === mainWindow.webContents.getURL()) return
    event.preventDefault()
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {})
    }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return mainWindow
}

app.setName('AgentHub')

app.whenReady().then(async () => {
  services = registerIpcHandlers()
  const win = createMainWindow()

  if (process.env.AGENTHUB_SMOKE_TEST === '1') {
    win.webContents.on('did-finish-load', async () => {
      try {
        await new Promise((r) => setTimeout(r, 900))
        const groups = services!.sessionIndex.listProjectGroups()
        const totalSessions = groups.reduce(
          (sum, g) => sum + g.sessions.length,
          0
        )
        const accounts = services!.accountPool.listAccounts()
        // Verify ESM SDK dynamic import works inside Electron main runtime
        const dynamicImportEsm = new Function('s', 'return import(s)')
        const sdk = await dynamicImportEsm('@anthropic-ai/claude-agent-sdk')
        console.log(
          JSON.stringify({
            smokeTest: 'PASS',
            sdkQueryType: typeof sdk.query,
            projectGroupCount: groups.length,
            totalSessionCount: totalSessions,
            sampleProjects: groups.slice(0, 5).map((g) => ({
              name: g.projectName,
              cwd: g.cwd,
              sessions: g.sessions.length,
              topTitle: g.sessions[0]?.title
            })),
            accountCount: accounts.length,
            vendorAccounts: services!.vendorAccounts
              .list()
              .map((a) => `${a.vendor}:${a.loggedIn ? 'signed-in' : 'signed-out'}`),
            vendorSessionCount: groups.reduce(
              (sum, g) => sum + g.sessions.filter((s) => s.vendor && s.vendor !== 'claude').length,
              0
            ),
            agyFound: Boolean(services!.vendorAccounts.resolveBinary('gemini')),
            codexFound: Boolean(services!.vendorAccounts.resolveBinary('codex'))
          })
        )
        app.exit(0)
      } catch (err) {
        console.error('SMOKE_TEST_FAIL:', err)
        app.exit(1)
      }
    })
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  if (services) {
    services.sessionIndex.stopWatching()
    services.teams.stopWatching()
    services.pty.killAll()
    services.vendorRunner.killAll()
  }
})
