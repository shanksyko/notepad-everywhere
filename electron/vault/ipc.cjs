// Ponte entre a tela de Vaults do app e o núcleo (core.cjs): chamadas via IPC + aviso quando arquivos mudam no disco
// (por você no Obsidian, por um agente de IA pelo servidor MCP, ou pelo Git).
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { app, dialog, ipcMain, shell } = require('electron')
const crypto = require('node:crypto')
const { VaultRegistry, parseNote } = require('./core.cjs')
const importers = require('./importers.cjs')
const extras = require('./extras.cjs')
const hashOf = (s) => crypto.createHash('sha1').update(s).digest('hex')

const apiRef = { current: null }
function makeRegistry() {
  const userData = app.getPath('userData')
  return new VaultRegistry(path.join(userData, 'vaults.json'), {
    modelCache: process.env.NE_MODEL_CACHE || path.join(userData, 'models'),
    defaultRoot: process.env.NE_VAULTS_ROOT || path.join(app.getPath('documents'), 'Notepad Everywhere Vaults'),
  })
}

/** Chamado pelo gatilho do Claude Code ("Notepad Everywhere.exe --sync-claude-code"): sem janela. */
function runClaudeCodeSync(backupFolder) {
  const registry = makeRegistry()
  const r = extras.syncClaudeCode(registry)
  // as sessões novas já vão para o backup (se houver pasta de backup conectada)
  if ((r.created || r.updated) && backupFolder) {
    try {
      r.backup = extras.backupVaults(registry, backupFolder).folder
    } catch {}
  }
  return r
}

function setup(getWindow, { backupFolder = () => null } = {}) {
  const userData = app.getPath('userData')
  const registry = makeRegistry()
  // ao abrir o app, traz as sessões do Claude Code que terminaram com o app fechado (se ligado)
  setTimeout(() => {
    try {
      const r = extras.syncClaudeCode(registry, { actor: 'sistema (Claude Code, ao abrir o app)' })
      if (r) backupAfterImport(r)
      if (r && r.created) {
        const w = getWindow()
        if (w && !w.isDestroyed()) w.webContents.send('vault:changed', { vault: r.vault, file: '00-Inbox/claude-code/' })
      }
    } catch {}
  }, 8000)
  const V = (name) => {
    const v = registry.get(name)
    // indexação da busca por significado: a tela mostra uma barra de progresso
    if (!v.onEmbedProgress)
      v.onEmbedProgress = (p) => {
        const w = getWindow()
        if (w && !w.isDestroyed()) w.webContents.send('vault:progress', p)
      }
    return v
  }

  /** conversas importadas entram no backup na hora (não só no próximo backup automático do app) */
  const backupAfterImport = (r) => {
    if (!r.created && !r.updated) return null
    if (!backupFolder()) return { done: false, reason: 'sem pasta de backup' }
    try {
      extras.backupVaults(registry, backupFolder())
      return { done: true, folder: backupFolder() }
    } catch (e) {
      return { done: false, reason: e.message }
    }
  }

  /* ---------- observa o vault aberto na tela ---------- */
  let watcher = null
  let watched = null
  let timer = null
  const watch = (name) => {
    let v
    try {
      v = V(name)
    } catch {
      return
    }
    if (watched === v.root) return
    if (watcher) watcher.close()
    watched = v.root
    try {
      watcher = fs.watch(v.root, { recursive: true }, (_ev, file) => {
        const f = String(file || '').replace(/\\/g, '/')
        if (f.startsWith('.ai/') || f.startsWith('.obsidian/') || f.startsWith('.git/') || f.includes('.tmp-')) return
        clearTimeout(timer)
        timer = setTimeout(() => {
          const w = getWindow()
          if (w && !w.isDestroyed()) w.webContents.send('vault:changed', { vault: v.name, file: f })
        }, 250)
      })
    } catch {
      watcher = null
    }
  }

  const human = 'você (app)'
  const api = {
    list: () => registry.list(),
    create: (name) => {
      const v = registry.create(name)
      return { name: v.name, path: v.root }
    },
    attachDialog: async () => {
      const r = await dialog.showOpenDialog(getWindow(), { title: 'Escolha a pasta do vault (pode ser um vault do Obsidian)', properties: ['openDirectory', 'createDirectory'] })
      if (r.canceled || !r.filePaths[0]) return null
      const v = registry.attach(r.filePaths[0])
      return { name: v.name, path: v.root }
    },
    detach: (name) => registry.detach(name),
    setActive: (name) => {
      registry.setActive(name)
      watch(name)
      return registry.list()
    },
    reveal: (name, rel) => {
      const v = V(name)
      return shell.openPath(rel ? path.dirname(v.abs(rel)) : v.root)
    },
    tree: (name) => {
      watch(name)
      return V(name).tree()
    },
    /** texto cru do arquivo (para o editor) */
    readRaw: (name, rel) => {
      const v = V(name)
      v.scan()
      const n = v.byPath(rel)
      const raw = fs.readFileSync(v.abs(rel), 'utf8')
      return {
        raw,
        hash: hashOf(raw),
        note: n ? v.read(rel, 'outline') : null,
        backlinks: n ? n.backlinks.map((b) => ({ ...v.brief(v.byPath(b.path)), context: b.context })) : [],
        outgoing: n ? n.links.map((l) => ({ ...v.brief(v.byPath(l.path)), context: l.context })) : [],
        broken: n ? n.broken : [],
      }
    },
    /**
     * Salva o que você digitou; só ajusta o "updated" do frontmatter.
     * baseHash = versão do arquivo quando você começou a editar. Se o arquivo mudou no disco desde então
     * (um agente, o Obsidian, o Git), não sobrescreve: devolve o conflito para a tela decidir.
     */
    writeRaw: (name, rel, raw, baseHash, force = false) => {
      const v = V(name)
      const p = v.abs(rel)
      const { hasFrontmatter, fm } = parseNote(raw)
      const d = new Date()
      const todayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      if (hasFrontmatter && fm.updated !== undefined && String(fm.updated) !== todayStr) raw = raw.replace(/^(---\r?\n[\s\S]*?^updated:)[ \t]*.*$/m, `$1 ${todayStr}`)
      return v.withLock(() => {
        const before = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null
        if (before === raw) return { saved: false, hash: hashOf(raw) }
        if (!force && baseHash && before !== null && hashOf(before) !== baseHash) return { conflict: true, disk: before, hash: hashOf(before) }
        v.snapshot(rel, human, raw)
        fs.writeFileSync(p, raw)
        v.refresh()
        return { saved: true, hash: hashOf(raw) }
      })
    },
    createNote: (name, input) => {
      const n = V(name).writeNote(input, { actor: human, reason: input.reason || 'criada no app' })
      return { path: n.path, slug: n.slug }
    },
    capture: (name, text, title) => V(name).capture(text, { title, actor: human }).path,
    inboxList: (name, opts) => V(name).inbox({ bodyChars: 6000, ...(opts || {}) }),
    processInbox: (name, item, note) => V(name).processInbox(item, note, { actor: human, reason: 'triagem da inbox' }).path,
    dismissInbox: (name, items) => V(name).dismissInbox(items, { actor: human, reason: 'descartado na triagem' }),
    versions: (name, rel) => V(name).versions(rel),
    readVersion: (name, rel, id) => V(name).readVersion(rel, id),
    restoreVersion: (name, rel, id) => V(name).restoreVersion(rel, id, { actor: human }),
    instructions: (name) => V(name).ownerInstructions(),
    setInstructions: (name, text) => V(name).setOwnerInstructions(text, { actor: human }),
    /**
     * Importa uma exportação de conversas (Claude, ChatGPT ou Gemini — descobre sozinho pelo conteúdo).
     * Sem "file", pergunta qual arquivo. opts.redact (padrão: sim) tampa senhas, chaves, CPFs e cartões.
     */
    importFile: async (name, files, opts = {}) => {
      const v = V(name)
      if (!files || (Array.isArray(files) && !files.length)) {
        const r = await dialog.showOpenDialog(getWindow(), {
          title: 'Escolha o que a IA exportou (pode marcar vários): Claude — manifest-….json ou os .zip; ChatGPT — .zip; Gemini — MyActivity.json',
          defaultPath: app.getPath('downloads'),
          filters: [{ name: 'Exportação de conversas', extensions: ['zip', 'json', 'jsonl'] }],
          properties: ['openFile', 'multiSelections'],
        })
        if (r.canceled || !r.filePaths.length) return null
        files = r.filePaths
      }
      files = [].concat(files)
      const ex = await importers.readExports(files)
      const label = files.length === 1 ? path.basename(files[0]) : `${files.length} arquivos`
      // exportação nova do Claude sem os .zip ao lado do manifesto: a tela mostra o que baixar
      if (!ex.groups.length) return { needDownload: true, missing: ex.missing, file: label, folder: path.dirname(files[0]), paths: files }
      const sum = { file: label, kind: ex.groups.map((g) => g.kind).join('+'), kinds: [], total: 0, created: 0, updated: 0, unchanged: 0, processed: 0, empty: 0, redacted: 0, folder: null, first: null, missing: ex.missing }
      for (const g of ex.groups) {
        const r = v.importConversations(g.chats, { actor: human, kind: g.kind, redact: opts.redact !== false })
        sum.kinds.push({ kind: g.kind, created: r.created, updated: r.updated })
        for (const k of ['created', 'updated', 'unchanged', 'processed', 'empty', 'redacted']) sum[k] += r[k]
        sum.total += g.total
        sum.folder = sum.folder || r.folder
        sum.first = sum.first || r.first
      }
      sum.backup = backupAfterImport(sum)
      return sum
    },
    /** abre no navegador os links de download que o manifesto do Claude traz (só endereços do claude.ai) */
    openExportLinks: (urls) => {
      const ok = [].concat(urls || []).filter((u) => /^https:\/\/claude\.ai\/export\//.test(String(u)))
      ok.forEach((u, i) => setTimeout(() => shell.openExternal(u), i * 700))
      return ok.length
    },
    importClaude: (name, file, opts) => api.importFile(name, file, opts),
    /** sessões do Claude Code salvas neste computador */
    claudeCodeInfo: () => {
      const list = importers.listClaudeCodeSessions()
      return { root: importers.claudeCodeRoot(), sessions: list.length, projects: [...new Set(list.map((s) => s.project))].length, sizeMb: Math.round(list.reduce((s, x) => s + x.size, 0) / 1048576) }
    },
    importClaudeCode: (name, opts = {}) => {
      const ex = importers.readClaudeCode()
      const r = { file: ex.root, ...V(name).importConversations(ex.chats, { actor: human, kind: 'claude-code', redact: opts.redact !== false }), total: ex.total }
      r.backup = backupAfterImport(r)
      return r
    },
    link: (name, from, to, reason) => V(name).link(from, to, { actor: human, reason }),
    move: (name, rel, folder, slug) => V(name).move(rel, { folder, slug, actor: human, reason: 'movida no app' }).path,
    archive: (name, rel) => V(name).archive(rel, { actor: human, reason: 'arquivada no app' }).path,
    search: (name, q, opts) => V(name).search(q, opts || {}),
    suggest: (name, rel) => V(name).suggestLinks(rel),
    traverse: (name, rel, depth) => V(name).traverse(rel, depth),
    health: (name) => V(name).health(),
    changelog: (name, limit) => V(name).changelog(limit || 200),
    context: (name) => V(name).context(),
    updateMocs: (name) => V(name).updateMocs({ actor: human, reason: 'pedido no app' }),
    graph: (name) => {
      const v = V(name)
      v.scan()
      const live = v.live()
      const set = new Set(live.map((n) => n.path))
      return {
        nodes: live.map((n) => ({ path: n.path, slug: n.slug, title: n.title, type: n.type, tags: n.tags, summary: n.summary, degree: n.links.length + n.backlinks.length })),
        edges: live.flatMap((n) => n.links.filter((l) => set.has(l.path)).map((l) => ({ from: n.path, to: l.path }))),
      }
    },
    /** pacote de contexto (divulgação progressiva) para colar em qualquer chat de IA */
    contextPack: async (name, scope, query) => {
      const v = V(name)
      const ctx = v.context()
      const lines = [`# Contexto do vault "${v.name}"`, '', '## Regras', ctx.rules.trim(), '']
      let notes
      if (query) notes = (await v.search(query, { scope, limit: 12 })).results
      else notes = v.inScope(scope).map((n) => v.brief(n))
      if (!scope || scope.kind === 'vault') lines.push('## Mapas de conteúdo (MOCs)', ...ctx.mocs.map((m) => `- ${m.link} — ${m.summary}`), '')
      lines.push(query ? `## Notas mais relevantes para "${query}"` : '## Notas no escopo (resumos)', ...notes.map((n) => `- ${n.link} (${n.type}) — ${n.summary || 'sem resumo'}`), '')
      if (scope && scope.kind === 'note') {
        const full = v.read(scope.note, 'full')
        lines.push(`## Nota em foco: ${full.link}`, full.body.trim(), '')
      }
      lines.push('Ao responder, cite as notas usadas com [[wikilinks]].')
      return lines.join('\n')
    },
    /** como conectar um agente de IA ao servidor MCP destes vaults */
    mcpConfig: () => {
      const packaged = app.isPackaged
      const script = packaged ? path.join(process.resourcesPath, 'app.asar', 'electron', 'vault', 'mcp-server.cjs') : path.join(__dirname, 'mcp-server.cjs')
      const env = { ELECTRON_RUN_AS_NODE: '1', NE_VAULTS_CONFIG: path.join(userData, 'vaults.json'), NE_MODEL_CACHE: path.join(userData, 'models') }
      const server = { command: process.execPath, args: [script], env }
      const q = (s) => (/\s/.test(s) ? `"${s}"` : s)
      return {
        server,
        agents: extras.agentConfigs(server),
        claudeDesktopJson: JSON.stringify({ mcpServers: { 'notepad-vaults': server } }, null, 2),
        claudeCodeCommand: `claude mcp add notepad-vaults --scope user ${Object.entries(env)
          .map(([k, val]) => `-e ${k}=${q(val)}`)
          .join(' ')} -- ${q(process.execPath)} ${q(script)}`,
        claudeDesktopConfigPath: path.join(app.getPath('appData'), 'Claude', 'claude_desktop_config.json'),
      }
    },
    installGemini: () => extras.installGemini(api.mcpConfig().server),
    installCodex: () => extras.installCodex(api.mcpConfig().server),
    /* salvar as sessões do Claude Code no vault, sozinho */
    claudeCodeAuto: () => extras.claudeCodeAutoStatus(registry),
    setClaudeCodeAuto: (vault) => extras.setClaudeCodeAuto(registry, vault || null, process.execPath),
    syncClaudeCodeNow: () => {
      const r = extras.syncClaudeCode(registry, { actor: human })
      r.backup = backupAfterImport(r)
      return r
    },
    /* backup dos vaults na mesma pasta do backup do app */
    backupVaults: () => extras.backupVaults(registry, backupFolder()),
    vaultBackups: () => extras.listVaultBackups(registry, backupFolder()),
    restoreVaultBackup: (name) => extras.restoreVaultBackup(registry, backupFolder(), name),
    /** acrescenta o servidor ao Claude Desktop (guarda uma cópia do arquivo antes de mudar) */
    installClaudeDesktop: () => {
      const cfg = api.mcpConfig()
      const p = cfg.claudeDesktopConfigPath
      let data = {}
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf8')
        try {
          data = JSON.parse(raw || '{}')
        } catch {
          throw new Error('O arquivo de configuração do Claude Desktop não é um JSON válido; não mexi nele: ' + p)
        }
        fs.writeFileSync(p + '.bak-notepad', raw)
      } else fs.mkdirSync(path.dirname(p), { recursive: true })
      data.mcpServers = { ...(data.mcpServers || {}), 'notepad-vaults': cfg.server }
      fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n')
      return { path: p, backup: fs.existsSync(p + '.bak-notepad') ? p + '.bak-notepad' : null }
    },
  }

  apiRef.current = api
  // o backup automático do app também espelha os vaults (Vaults/<nome>/ na pasta de backup)
  api._afterAppBackup = () =>
    setTimeout(() => {
      try {
        if (backupFolder()) extras.backupVaults(registry, backupFolder())
      } catch {}
    }, 50)

  ipcMain.handle('vault:call', async (_e, method, args) => {
    const f = api[method]
    if (typeof f !== 'function') throw new Error('Operação desconhecida: ' + method)
    return f(...(Array.isArray(args) ? args : []))
  })
}

module.exports = { setup, runClaudeCodeSync, afterAppBackup: () => apiRef.current && apiRef.current._afterAppBackup() }
