// Coisas em volta dos vaults que não são o vault em si:
//  • salvar sozinho as sessões do Claude Code no vault (gatilho "SessionEnd" do Claude Code + ao abrir o app);
//  • cópia dos vaults na pasta de backup do app (espelho: Vaults/<nome>/) e restauração;
//  • configuração pronta para outros agentes (Gemini CLI, Antigravity, Codex, Hermes, OpenBot…).
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const importers = require('./importers.cjs')

/* ============================================================
   Claude Code → vault, automático
   ============================================================ */
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
const claudeSettingsPath = () => path.join(claudeDir(), 'settings.json')
const HOOK_FLAG = '--sync-claude-code'
const hookCommand = (exe) => `"${exe.replace(/\\/g, '/')}" ${HOOK_FLAG}`
const isOurHook = (h) => h && typeof h.command === 'string' && h.command.includes(HOOK_FLAG)

function readJson(p, fallback) {
  if (!fs.existsSync(p)) return fallback
  const raw = fs.readFileSync(p, 'utf8')
  try {
    return JSON.parse(raw.replace(/^﻿/, '') || '{}')
  } catch {
    throw new Error(`O arquivo ${p} não é um JSON válido; não mexi nele.`)
  }
}
function writeJsonWithBackup(p, data) {
  if (fs.existsSync(p)) fs.copyFileSync(p, p + '.bak-notepad')
  else fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n')
}

/** Estado do salvamento automático: em qual vault, última sincronização e se o gatilho está instalado. */
function claudeCodeAutoStatus(registry) {
  const c = registry.load()
  let installed = false
  try {
    const s = readJson(claudeSettingsPath(), {})
    installed = ((s.hooks && s.hooks.SessionEnd) || []).some((m) => (m.hooks || []).some(isOurHook))
  } catch {}
  return { vault: (c.claudeCodeSync && c.claudeCodeSync.vault) || null, lastSync: (c.claudeCodeSync && c.claudeCodeSync.lastMs) || 0, hookInstalled: installed, settingsPath: claudeSettingsPath() }
}

/**
 * Liga (vault = nome) ou desliga (vault = null) o salvamento automático. Ao ligar, acrescenta um gatilho
 * "SessionEnd" no settings.json do Claude Code (com cópia .bak-notepad antes); ao desligar, tira só o nosso gatilho.
 */
function setClaudeCodeAuto(registry, vault, exe) {
  const c = registry.load()
  const p = claudeSettingsPath()
  const s = readJson(p, {})
  s.hooks = s.hooks || {}
  const without = (s.hooks.SessionEnd || []).map((m) => ({ ...m, hooks: (m.hooks || []).filter((h) => !isOurHook(h)) })).filter((m) => m.hooks.length)
  if (vault) {
    registry.get(vault) // confere que existe
    s.hooks.SessionEnd = [...without, { hooks: [{ type: 'command', command: hookCommand(exe), timeout: 120 }] }]
    c.claudeCodeSync = { vault, lastMs: (c.claudeCodeSync && c.claudeCodeSync.vault === vault && c.claudeCodeSync.lastMs) || 0 }
  } else {
    if (without.length) s.hooks.SessionEnd = without
    else delete s.hooks.SessionEnd
    if (!Object.keys(s.hooks).length) delete s.hooks
    delete c.claudeCodeSync
  }
  writeJsonWithBackup(p, s)
  registry.save(c)
  return claudeCodeAutoStatus(registry)
}

/** Importa as sessões do Claude Code modificadas desde a última vez (o gatilho e a abertura do app chamam isto). */
function syncClaudeCode(registry, { actor = 'sistema (Claude Code)' } = {}) {
  const c = registry.load()
  const cfg = c.claudeCodeSync
  if (!cfg || !cfg.vault) return { skipped: 'desligado' }
  const started = Date.now()
  // margem de 2 min: uma sessão que ainda estava sendo gravada na última vez entra de novo (e é só atualizada)
  const ex = importers.readClaudeCode({ sinceMs: Math.max(0, (cfg.lastMs || 0) - 120000) })
  const r = registry.get(cfg.vault).importConversations(ex.chats, { actor, kind: 'claude-code', redact: true })
  const c2 = registry.load()
  if (c2.claudeCodeSync) (c2.claudeCodeSync.lastMs = started), registry.save(c2)
  return { vault: cfg.vault, ...r, total: ex.total }
}

/* ============================================================
   Backup: espelho dos vaults na pasta de backup do app
   ============================================================ */
const SKIP = (rel) => /(^|\/)(\.git|node_modules|\.trash)(\/|$)/.test(rel) || rel === '.ai/embeddings.json' || rel === '.ai/write.lock' || /\.tmp-\d+$/.test(rel)
function walkFiles(root, rel = '', out = new Map()) {
  let entries = []
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const r = rel ? rel + '/' + e.name : e.name
    if (SKIP(r)) continue
    if (e.isDirectory()) walkFiles(root, r, out)
    else if (e.isFile()) out.set(r, fs.statSync(path.join(root, r)))
  }
  return out
}
/** Copia o que mudou de src para dest e apaga em dest o que não existe mais em src. */
function mirror(src, dest) {
  const a = walkFiles(src)
  const b = walkFiles(dest)
  let copied = 0, removed = 0
  for (const [rel, st] of a) {
    const o = b.get(rel)
    if (o && o.size === st.size && Math.abs(o.mtimeMs - st.mtimeMs) < 2000) continue
    const to = path.join(dest, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(path.join(src, rel), to)
    fs.utimesSync(to, st.atime, st.mtime)
    copied++
  }
  for (const rel of b.keys())
    if (!a.has(rel)) {
      fs.rmSync(path.join(dest, rel), { force: true })
      removed++
    }
  return { copied, removed }
}
const safeName = (n) => String(n).replace(/[\\/:*?"<>|]/g, '_')
function backupVaults(registry, backupFolder) {
  if (!backupFolder) throw new Error('Nenhuma pasta de backup conectada (Backup → conectar uma pasta).')
  const out = []
  const base = path.join(backupFolder, 'Vaults')
  for (const v of registry.list().vaults) {
    if (!v.exists) continue
    const r = mirror(v.path, path.join(base, safeName(v.name)))
    out.push({ name: v.name, ...r })
  }
  fs.mkdirSync(base, { recursive: true })
  fs.writeFileSync(path.join(base, 'vaults.json'), JSON.stringify({ at: new Date().toISOString(), vaults: out.map((v) => v.name) }, null, 2) + '\n')
  return { folder: base, vaults: out }
}
function listVaultBackups(registry, backupFolder) {
  const base = backupFolder && path.join(backupFolder, 'Vaults')
  if (!base || !fs.existsSync(base)) return { folder: base || null, vaults: [] }
  const mine = new Set(registry.list().vaults.map((v) => safeName(v.name).toLowerCase()))
  const vaults = fs
    .readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const files = walkFiles(path.join(base, d.name))
      const notes = [...files.keys()].filter((f) => f.endsWith('.md') && !f.startsWith('.ai/')).length
      const last = Math.max(0, ...[...files.values()].map((s) => s.mtimeMs))
      return { name: d.name, notes, last: last ? new Date(last).toISOString() : null, alreadyHere: mine.has(d.name.toLowerCase()) }
    })
  return { folder: base, vaults }
}
/** Traz um vault do backup para a pasta padrão de vaults e o cadastra (nunca sobrescreve uma pasta existente). */
function restoreVaultBackup(registry, backupFolder, name) {
  const src = path.join(backupFolder, 'Vaults', safeName(name))
  if (!fs.existsSync(src)) throw new Error('Esse vault não está no backup.')
  let dest = path.join(registry.defaultRoot, safeName(name))
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(registry.defaultRoot, `${safeName(name)} (restaurado ${i - 1})`)
  mirror(src, dest)
  const v = registry.attach(dest, path.basename(dest))
  return { name: v.name, path: dest }
}

/* ============================================================
   Configuração pronta para outros agentes
   ============================================================ */
const tomlStr = (s) => JSON.stringify(String(s))
function agentConfigs(server) {
  const name = 'notepad-vaults'
  const json = JSON.stringify({ mcpServers: { [name]: server } }, null, 2)
  const envToml = Object.entries(server.env).map(([k, v]) => `${k} = ${tomlStr(v)}`).join(', ')
  const codexToml = `[mcp_servers.${name}]\ncommand = ${tomlStr(server.command)}\nargs = [${server.args.map(tomlStr).join(', ')}]\nenv = { ${envToml} }\n`
  const yq = (s) => JSON.stringify(String(s))
  const hermesYaml = `mcp_servers:\n  ${name}:\n    command: ${yq(server.command)}\n    args: [${server.args.map(yq).join(', ')}]\n    env:\n${Object.entries(server.env).map(([k, v]) => `      ${k}: ${yq(v)}`).join('\n')}\n`
  const home = os.homedir()
  return {
    name,
    json,
    fields: { name, type: 'stdio', command: server.command, args: server.args.join(' '), argsList: server.args, env: Object.entries(server.env).map(([k, v]) => `${k}=${v}`).join('\n') },
    gemini: { path: path.join(process.env.NE_GEMINI_DIR || path.join(home, '.gemini'), 'settings.json'), json },
    codex: { path: path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'), toml: codexToml },
    hermes: { path: path.join(home, '.hermes', 'config.yaml'), yaml: hermesYaml },
  }
}
/** Acrescenta o servidor no settings.json do Gemini CLI (cópia .bak-notepad antes). */
function installGemini(server) {
  const p = agentConfigs(server).gemini.path
  const s = readJson(p, {})
  s.mcpServers = { ...(s.mcpServers || {}), 'notepad-vaults': server }
  writeJsonWithBackup(p, s)
  return { path: p }
}
/** Acrescenta (ou troca) a seção [mcp_servers.notepad-vaults] no config.toml do Codex (cópia .bak-notepad antes). */
function installCodex(server) {
  const cfg = agentConfigs(server).codex
  let raw = fs.existsSync(cfg.path) ? fs.readFileSync(cfg.path, 'utf8') : ''
  if (raw) fs.copyFileSync(cfg.path, cfg.path + '.bak-notepad')
  else fs.mkdirSync(path.dirname(cfg.path), { recursive: true })
  // remove a seção antiga (até o próximo cabeçalho [..] que não seja subtabela dela)
  raw = raw.replace(/^\[mcp_servers\.notepad-vaults(\.[^\]]*)?\][^\n]*\n(?:(?!\[)[^\n]*\n?)*/gm, '')
  fs.writeFileSync(cfg.path, raw.replace(/\s*$/, '') + (raw.trim() ? '\n\n' : '') + cfg.toml)
  return { path: cfg.path }
}

module.exports = { HOOK_FLAG, claudeSettingsPath, claudeCodeAutoStatus, setClaudeCodeAuto, syncClaudeCode, mirror, backupVaults, listVaultBackups, restoreVaultBackup, agentConfigs, installGemini, installCodex }
