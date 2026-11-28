// Importa conversas de IAs para a caixa de entrada de um vault (uma nota .md por conversa).
//   • Claude (claude.ai / app Desktop): Configurações → Privacidade → Exportar dados → .zip com conversations.json (+ projects.json)
//   • ChatGPT: Configurações → Controles de dados → Exportar dados → .zip com conversations.json
//   • Gemini: Google Takeout → "Minha atividade" → "Apps do Gemini", formato JSON → MyActivity.json
//   • Claude Code: lido direto do seu computador (~/.claude/projects/*/*.jsonl)
// Tudo vira um formato comum ("chat") e o núcleo (core.cjs) grava as notas.
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const pad = (n) => String(n).padStart(2, '0')
const dateOf = (v) => {
  if (v == null || v === '') return null
  const d = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v)
  return isNaN(d.getTime()) ? null : d
}
const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const when = (d) => `${day(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
const oneLine = (s, max) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1).replace(/\s+\S*$/, '') + '…' : t
}

/** De onde veio cada tipo de conversa: pasta na inbox, tags e nome de quem responde. */
const KINDS = {
  claude: { label: 'Claude', assistant: 'Claude', source: 'claude.ai', folder: '00-Inbox/claude', tags: ['claude', 'conversa-importada'] },
  'claude-code': { label: 'Claude Code', assistant: 'Claude Code', source: 'claude-code', folder: '00-Inbox/claude-code', tags: ['claude-code', 'conversa-importada'] },
  chatgpt: { label: 'ChatGPT', assistant: 'ChatGPT', source: 'chatgpt', folder: '00-Inbox/chatgpt', tags: ['chatgpt', 'conversa-importada'] },
  gemini: { label: 'Gemini', assistant: 'Gemini', source: 'gemini', folder: '00-Inbox/gemini', tags: ['gemini', 'conversa-importada'] },
}

/* ============================================================
   Arquivo exportado (.zip ou .json): descobre de qual IA é
   ============================================================ */
/**
 * Lê um ou mais arquivos exportados e separa o que achou por origem.
 * Aceita: .zip ou .json do Claude (formato antigo: um .zip com conversations.json; formato novo: um
 * manifest-….json que aponta para vários .zip — conversations-000.zip, projects-000.zip… — baixados ao lado dele),
 * .zip/.json do ChatGPT, MyActivity.json do Gemini e transcrições .jsonl do Claude Code.
 * Devolve { groups: [{ kind, total, chats }], missing: [{ filename, category, url }], files }.
 */
async function readExports(input) {
  const list = [].concat(input).filter(Boolean)
  const entries = [] // { name, text, from }
  const missing = []
  const seenZip = new Set()
  let manifests = 0
  let geminiHtml = false
  let emptyZip = null
  const loadZip = async (buf, label) => {
    const JSZip = require('jszip')
    const zip = await JSZip.loadAsync(buf)
    let n = 0
    for (const f of Object.values(zip.files)) {
      if (f.dir) continue
      const low = f.name.toLowerCase()
      if (low.endsWith('.html') && /gemini/i.test(f.name)) {
        geminiHtml = true
        continue
      }
      if (!/\.(json|jsonl)$/.test(low) || /(^|\/)(users|memories|feedback|light_metadata)[^/]*\.json$/.test(low)) continue
      entries.push({ name: f.name, text: await f.async('string'), from: label })
      n++
    }
    if (!n) emptyZip = label
  }
  const take = async (file) => {
    const buf = fs.readFileSync(file)
    if (buf[0] === 0x50 && buf[1] === 0x4b) {
      if (seenZip.has(path.resolve(file))) return
      seenZip.add(path.resolve(file))
      return loadZip(buf, path.basename(file))
    }
    const text = buf.toString('utf8').replace(/^﻿/, '')
    let data = null
    try {
      data = JSON.parse(text)
    } catch {}
    // manifesto da exportação nova do Claude: os .zip de verdade são baixados à parte, para a mesma pasta
    if (data && !Array.isArray(data) && Array.isArray(data.data_files)) {
      manifests++
      const dir = path.dirname(file)
      const here = fs.readdirSync(dir)
      for (const df of data.data_files) {
        const name = String(df.filename || '')
        if (!/^[\w.-]+\.zip$/i.test(name)) continue
        if (/^(light_metadata|memories|feedback|frames)-/i.test(name)) continue // não são conversas
        // o navegador pode ter salvo como "conversations-000 (1).zip"
        const stem = name.replace(/\.zip$/i, '')
        const found = here.find((f) => f === name) || here.find((f) => f.startsWith(stem) && /\.zip$/i.test(f))
        if (found) await take(path.join(dir, found))
        else missing.push({ filename: name, category: df.category || stem.replace(/-\d+$/, ''), url: /^https:\/\/claude\.ai\//.test(df.export_url || '') ? df.export_url : null })
      }
      return
    }
    if (/\.html?$/i.test(file)) {
      geminiHtml = true
      return
    }
    entries.push({ name: path.basename(file), text, from: path.basename(file) })
  }
  for (const f of list) await take(f)

  const claude = [], design = [], designNew = [], projects = [], gpt = [], gem = [], code = []
  let badJson = 0
  const classify = (item, hint) => {
    if (!item || typeof item !== 'object') return
    if (Array.isArray(item.chat_messages)) return (/design/i.test(hint) ? design : claude).push(item)
    // design_chats da exportação nova: { uuid, title, project, messages: [{ role, content: { content, attachments, contentBlocks } }] }
    if (Array.isArray(item.messages) && item.uuid && ('title' in item || item.project)) return designNew.push(item)
    if (item.mapping && typeof item.mapping === 'object') return gpt.push(item)
    if ((item.header || item.products) && (item.title || item.safeHtmlItem)) return gem.push(item)
    if ((item.uuid || item.id) && item.name !== undefined && (Array.isArray(item.docs) || item.prompt_template !== undefined)) return projects.push(item)
  }
  for (const e of entries) {
    const hint = e.from + '/' + e.name
    if (/\.jsonl$/i.test(e.name)) {
      const lines = e.text.split('\n').filter((l) => l.trim())
      let first = null
      try {
        first = JSON.parse(lines[0])
      } catch {}
      if (first && (first.sessionId || first.type === 'user' || first.type === 'summary' || first.type === 'custom-title')) {
        code.push(readClaudeCodeSessionText(e.text, path.posix.basename(e.name, '.jsonl')))
        continue
      }
      for (const l of lines) {
        try {
          classify(JSON.parse(l), hint)
        } catch {}
      }
      continue
    }
    let data
    try {
      data = JSON.parse(e.text.replace(/^﻿/, ''))
    } catch {
      badJson++
      continue
    }
    if (!Array.isArray(data) && data && Array.isArray(data.conversations)) data = data.conversations
    for (const item of [].concat(data)) classify(item, hint)
  }

  const groups = []
  if (claude.length || design.length || designNew.length || projects.length) {
    const chats = [...claude.map(fromClaude), ...design.map((c) => ({ ...fromClaude(c), folder: '00-Inbox/claude/design' })), ...designNew.map(fromClaudeDesign), ...projects.map(fromClaudeProject)].filter(Boolean)
    groups.push({ kind: 'claude', total: claude.length + design.length + designNew.length + projects.length, chats })
  }
  if (gpt.length) groups.push({ kind: 'chatgpt', total: gpt.length, chats: gpt.map(fromChatGPT).filter(Boolean) })
  const gemOnly = gem.filter((e) => /gemini|bard/i.test([e.header, ...(e.products || [])].join(' ')))
  if (gemOnly.length) groups.push({ kind: 'gemini', total: gemOnly.length, chats: fromGemini(gemOnly) })
  if (code.length) groups.push({ kind: 'claude-code', total: code.length, chats: code })

  if (!groups.length) {
    if (missing.length) return { groups, missing, manifests }
    if (geminiHtml) throw new Error('A exportação do Gemini veio em HTML. No Google Takeout, em "Minha atividade", clique em "Vários formatos" e escolha JSON; depois importe o MyActivity.json.')
    if (emptyZip && !entries.length) throw new Error(`O arquivo ${emptyZip} não tem conversas que eu reconheça (conversations.json do Claude/ChatGPT, MyActivity.json do Gemini ou sessões .jsonl).`)
    if (badJson && badJson === entries.length) throw new Error('Não consegui ler o arquivo: ele não é um .zip nem um JSON válido de exportação.')
    // arquivos válidos, mas sem conversas (ex.: users.json); uma lista vazia de conversas é aceita
    if (entries.length && entries.every((e) => /^\s*\[\s*\]\s*$/.test(e.text))) return { groups: [{ kind: 'claude', total: 0, chats: [] }], missing, manifests }
    throw new Error('Este arquivo não parece ser uma exportação de conversas do Claude, do ChatGPT ou do Gemini.')
  }
  return { groups, missing, manifests }
}
/** Um arquivo, uma origem (usado nos testes e por compatibilidade). */
async function readExport(file) {
  const r = await readExports(file)
  if (!r.groups.length) throw new Error('Faltam os arquivos ' + r.missing.map((m) => m.filename).join(', ') + ' ao lado do manifesto.')
  return r.groups[0]
}

/* ---------- Claude ---------- */
function claudeText(m) {
  let t = ''
  if (Array.isArray(m.content) && m.content.length)
    t = m.content
      .map((c) =>
        !c
          ? ''
          : c.type === 'text'
            ? c.text || ''
            : c.type === 'tool_use'
              ? `> _(usou a ferramenta ${c.name || '?'})_`
              : c.type === 'image'
                ? '_(imagem)_'
                : c.type === 'document'
                  ? `_(documento${c.title || c.name ? ': ' + (c.title || c.name) : ''})_`
                  : '',
      )
      .filter((s) => s.trim())
      .join('\n\n')
  if (!t.trim()) t = m.text || ''
  return t.trim()
}
function fromClaude(c) {
  if (!c || typeof c !== 'object') return null
  const messages = (Array.isArray(c.chat_messages) ? c.chat_messages : []).map((m) => ({
    who: m && m.sender === 'human' ? 'Você' : 'Claude',
    at: dateOf(m && m.created_at),
    text: m ? claudeText(m) : '',
    files: m ? [...(m.attachments || []), ...(m.files || [])].map((f) => f && (f.file_name || f.name)).filter(Boolean) : [],
  }))
  return { uuid: c.uuid || c.id, title: c.name, summary: c.summary, created: dateOf(c.created_at), updated: dateOf(c.updated_at), url: c.uuid ? `https://claude.ai/chat/${c.uuid}` : null, messages }
}
function fromClaudeProject(p) {
  if (!p || typeof p !== 'object' || !(p.uuid || p.id)) return null
  const messages = []
  if (p.description || p.prompt_template) messages.push({ who: 'Projeto', at: dateOf(p.created_at), text: [p.description && `**Descrição:** ${p.description}`, p.prompt_template && `**Instruções do projeto:**\n\n${p.prompt_template}`].filter(Boolean).join('\n\n'), files: [] })
  for (const d of p.docs || []) {
    let text = String(d.content || '')
    if (text.length > 60000) text = text.slice(0, 60000) + '\n\n_(documento cortado na importação: muito longo)_'
    messages.push({ who: `Documento: ${d.filename || 'sem nome'}`, at: dateOf(d.created_at), text, files: [] })
  }
  return { uuid: 'project:' + (p.uuid || p.id), title: `Projeto: ${p.name || 'sem nome'}`, summary: p.description, created: dateOf(p.created_at), updated: dateOf(p.updated_at), url: p.uuid ? `https://claude.ai/project/${p.uuid}` : null, folder: '00-Inbox/claude/projetos', messages }
}

function fromClaudeDesign(d) {
  if (!d || !Array.isArray(d.messages)) return null
  const messages = d.messages.map((m) => {
    const c = m && m.content && typeof m.content === 'object' ? m.content : { content: m && m.content }
    let text = typeof c.content === 'string' ? c.content : ''
    const tools = (c.contentBlocks || []).filter((b) => b && b.type === 'tool_call').map((b) => (b.toolCall && b.toolCall.name) || '?')
    if (tools.length) {
      const count = tools.reduce((acc, n) => ((acc[n] = (acc[n] || 0) + 1), acc), {})
      text += `${text ? '\n\n' : ''}> _(usou: ${Object.entries(count).map(([n, k]) => (k > 1 ? `${n} ×${k}` : n)).join(', ')})_`
    }
    return {
      who: (m && m.role) === 'user' ? 'Você' : 'Claude',
      at: dateOf((m && m.created_at) || c.timestamp),
      text: text.trim(),
      files: (c.attachments || []).map((a) => a && a.name).filter(Boolean),
    }
  })
  const project = d.project && d.project.name
  return {
    uuid: 'design:' + d.uuid,
    title: d.title || (project ? `Design — ${project}` : ''),
    summary: project ? `Conversa de design do projeto "${project}".` : '',
    created: dateOf(d.created_at),
    updated: dateOf(d.updated_at),
    url: null,
    folder: '00-Inbox/claude/design',
    messages,
  }
}

/* ---------- ChatGPT ---------- */
function fromChatGPT(c) {
  if (!c || !c.mapping) return null
  // a conversa é uma árvore (respostas regeneradas viram ramos): segue o ramo que estava aberto (current_node)
  const map = c.mapping
  let id = c.current_node && map[c.current_node] ? c.current_node : Object.keys(map).find((k) => !(map[k].children || []).length)
  const chain = []
  const seen = new Set()
  while (id && map[id] && !seen.has(id)) {
    seen.add(id)
    chain.push(map[id])
    id = map[id].parent
  }
  chain.reverse()
  const messages = []
  for (const node of chain) {
    const m = node.message
    if (!m || !m.author) continue
    const role = m.author.role
    if (role !== 'user' && role !== 'assistant') continue
    if (m.metadata && (m.metadata.is_visually_hidden_from_conversation || m.metadata.is_user_system_message)) continue
    const ct = m.content || {}
    let text = ''
    if (ct.content_type === 'text' || ct.content_type === 'multimodal_text') text = (ct.parts || []).map((p) => (typeof p === 'string' ? p : p && p.content_type === 'image_asset_pointer' ? '_(imagem)_' : '')).filter(Boolean).join('\n\n')
    else if (ct.content_type === 'code') text = '```\n' + (ct.text || '') + '\n```'
    else continue // pensamentos, resultados de ferramentas, contexto do sistema
    const files = ((m.metadata && m.metadata.attachments) || []).map((a) => a && a.name).filter(Boolean)
    if (!text.trim() && !files.length) continue
    messages.push({ who: role === 'user' ? 'Você' : 'ChatGPT', at: dateOf(m.create_time), text: text.trim(), files })
  }
  const cid = c.conversation_id || c.id
  return { uuid: cid, title: c.title, summary: '', created: dateOf(c.create_time), updated: dateOf(c.update_time), url: cid ? `https://chatgpt.com/c/${cid}` : null, messages }
}

/* ---------- Gemini (Google Takeout, MyActivity.json) ---------- */
const htmlToText = (h) =>
  String(h || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
function fromGemini(entries) {
  // o Takeout não diz quais perguntas eram da mesma conversa: juntamos por dia (uma nota por dia de uso)
  const byDay = new Map()
  for (const e of entries) {
    const at = dateOf(e.time)
    if (!at) continue
    const k = day(at)
    if (!byDay.has(k)) byDay.set(k, [])
    byDay.get(k).push({ e, at })
  }
  const chats = []
  for (const [k, list] of byDay) {
    list.sort((a, b) => a.at - b.at)
    const messages = []
    for (const { e, at } of list) {
      const q = String(e.title || '').replace(/^(Prompted|Asked|Solicitou|Solicitado|Perguntou|Você perguntou|Comando)\s*:?\s*/i, '').trim()
      if (q) messages.push({ who: 'Você', at, text: q, files: [] })
      const a = (e.safeHtmlItem || []).map((x) => htmlToText(x && x.html)).filter(Boolean).join('\n\n')
      if (a) messages.push({ who: 'Gemini', at, text: a, files: (e.attachedFiles || []).filter((f) => typeof f === 'string') })
    }
    const first = messages.find((m) => m.who === 'Você')
    chats.push({ uuid: 'gemini-' + k, title: `Gemini — ${k}${first ? ': ' + oneLine(first.text, 50) : ''}`, summary: `${list.length} pergunta(s) ao Gemini em ${k}.`, created: list[0].at, updated: list[list.length - 1].at, url: null, messages })
  }
  return chats
}

/* ============================================================
   Claude Code: sessões salvas no seu computador
   ============================================================ */
function claudeCodeRoot() {
  return process.env.NE_CLAUDE_CODE_DIR || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')
}
/** Lista as sessões (arquivos .jsonl) com data de modificação. */
function listClaudeCodeSessions(root = claudeCodeRoot()) {
  const out = []
  let dirs = []
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())
  } catch {
    return out
  }
  for (const d of dirs) {
    const dir = path.join(root, d.name)
    for (const f of fs.readdirSync(dir, { withFileTypes: true }))
      if (f.isFile() && f.name.endsWith('.jsonl')) {
        const p = path.join(dir, f.name)
        const st = fs.statSync(p)
        out.push({ file: p, project: d.name, mtimeMs: st.mtimeMs, size: st.size })
      }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs)
}
const CC_NOISE = /^\s*(<local-command-(caveat|stdout|stderr)>|\[Request interrupted|Caveat: The messages below)/
function cleanUserText(s) {
  let t = String(s)
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
  t = t.replace(/<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>/g, '')
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(t)
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)
    return `\`${cmd[1].trim()}${args && args[1].trim() ? ' ' + args[1].trim() : ''}\``
  }
  t = t.replace(/<\/?pasted_content[^>]*>/g, '')
  return t.trim()
}
/** Lê uma sessão do Claude Code (.jsonl) e devolve no formato comum. */
function readClaudeCodeSession(file) {
  return readClaudeCodeSessionText(fs.readFileSync(file, 'utf8'), path.basename(file, '.jsonl'))
}
function readClaudeCodeSessionText(text, fallbackId) {
  const lines = String(text).split('\n')
  let title = '', sessionId = fallbackId, cwd = '', first = null, last = null
  const messages = []
  let tools = [] // ferramentas usadas desde a última mensagem de texto do Claude
  const flushTools = () => {
    if (!tools.length) return
    const count = tools.reduce((m, n) => ((m[n] = (m[n] || 0) + 1), m), {})
    const s = Object.entries(count).map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ')
    const lastMsg = messages[messages.length - 1]
    if (lastMsg && lastMsg.who === 'Claude Code') lastMsg.text += `\n\n> _(usou: ${s})_`
    else messages.push({ who: 'Claude Code', at: last, text: `> _(usou: ${s})_`, files: [] })
    tools = []
  }
  for (const line of lines) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (e.type === 'custom-title' && e.customTitle) title = e.customTitle
    if (e.type === 'summary' && e.summary && !title) title = e.summary
    if (e.type !== 'user' && e.type !== 'assistant') continue
    if (e.isSidechain || e.isMeta || e.isCompactSummary) continue
    const at = dateOf(e.timestamp)
    if (at) (first = first || at), (last = at)
    if (e.sessionId) sessionId = e.sessionId
    if (e.cwd && !cwd) cwd = e.cwd
    const content = e.message && e.message.content
    if (e.type === 'user') {
      const parts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter((c) => c && c.type === 'text').map((c) => c.text) : []
      const images = Array.isArray(content) ? content.filter((c) => c && c.type === 'image').length : 0
      const text = parts.filter((p) => !CC_NOISE.test(p)).map(cleanUserText).filter(Boolean).join('\n\n')
      if (!text && !images) continue // resultados de ferramentas
      flushTools()
      messages.push({ who: 'Você', at, text: text + (images ? `${text ? '\n\n' : ''}_(${images} imagem(ns))_` : ''), files: [] })
    } else if (Array.isArray(content)) {
      for (const c of content) {
        if (c && c.type === 'tool_use') tools.push(c.name || '?')
        else if (c && c.type === 'text' && c.text && c.text.trim()) {
          flushTools()
          const lastMsg = messages[messages.length - 1]
          if (lastMsg && lastMsg.who === 'Claude Code' && !/_\(usou: /.test(lastMsg.text)) lastMsg.text += '\n\n' + c.text.trim()
          else messages.push({ who: 'Claude Code', at, text: c.text.trim(), files: [] })
        }
      }
    }
  }
  flushTools()
  const project = cwd ? path.basename(cwd) : ''
  const firstUser = messages.find((m) => m.who === 'Você')
  for (const m of messages) if (m.text.length > 15000) m.text = m.text.slice(0, 15000) + '\n\n_(mensagem cortada na importação: muito longa)_'
  return {
    uuid: sessionId,
    title: (project ? `[${project}] ` : '') + (oneLine(title, 80) || oneLine(firstUser && firstUser.text, 60) || 'Sessão do Claude Code'),
    summary: (cwd ? `Sessão do Claude Code em ${cwd}. ` : '') + oneLine(firstUser && firstUser.text, 160),
    created: first,
    updated: last,
    url: null,
    extraTags: project ? [project] : [],
    messages,
  }
}
/** Lê as sessões do Claude Code (todas, ou só as modificadas depois de sinceMs). */
function readClaudeCode({ root, sinceMs = 0 } = {}) {
  const list = listClaudeCodeSessions(root || claudeCodeRoot()).filter((s) => s.mtimeMs > sinceMs)
  const chats = []
  for (const s of list) {
    try {
      chats.push(readClaudeCodeSession(s.file))
    } catch {}
  }
  return { kind: 'claude-code', total: list.length, chats, root: root || claudeCodeRoot() }
}

/* ============================================================
   Dados sensíveis: tampados antes de entrar no vault
   ============================================================ */
const cpfOk = (d) => {
  if (/^(\d)\1{10}$/.test(d)) return false
  const calc = (n) => {
    let s = 0
    for (let i = 0; i < n; i++) s += +d[i] * (n + 1 - i)
    const r = (s * 10) % 11
    return r === 10 ? 0 : r
  }
  return calc(9) === +d[9] && calc(10) === +d[10]
}
const luhn = (d) => {
  let s = 0
  for (let i = 0; i < d.length; i++) {
    let x = +d[d.length - 1 - i]
    if (i % 2) (x *= 2), x > 9 && (x -= 9)
    s += x
  }
  return s % 10 === 0
}
const NOT_A_SECRET_WORDS = /^(?:string|number|boolean|bool|null|none|nil|undefined|str|int|any|object|true|false|required|optional|process\.env\b.*|os\.environ\b.*|os\.getenv\b.*|env\.\S*|getenv\b.*|config\.\S*|settings\.\S*|self\.\S*|this\.\S*|req\.\S*|request\.\S*|\$\{.*|\$[A-Za-z_]\w*|\{\{.*|<.*|\[.*|\(.*|(?:sua|seu|your)[_-](?:senha|password|token|chave|key|api|secret)\S*|x{3,}|\*{3,}\S*|\.{3,}|example\S*|exemplo\S*|changeme|placeholder\S*|senha|password|secret|token)$/i
const NOT_A_SECRET = { test: (v) => NOT_A_SECRET_WORDS.test(v) || /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(v) || /^[A-Z]{4,}$/.test(v) }
const SECRET_RULES = [
  ['chave privada', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ['chave de API', /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[abprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{20,}|rk_live_[A-Za-z0-9]{20,})\b/g],
  ['token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ['token', /\b(Bearer)\s+[A-Za-z0-9._~+/-]{20,}=*/g, (m, b) => `${b} [removido: token]`],
  // "senha: valor" — mas não código ("token: string", "password = process.env.X", "API_KEY = TOKEN_NAME") nem exemplos ("sua_senha")
  ['senha', /\b((?:senha|password|passwd|pwd|secret|segredo|api[_-]?key|token|client[_-]?secret)\b["']?\s*[:=]\s*)(["']?)([^\s"'`,;]{4,})\2/gi, (m, k, q, v) => (NOT_A_SECRET.test(v) ? m : `${k}${q}[removido: senha]${q}`)],
  ['CPF', /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, (m) => (cpfOk(m.replace(/\D/g, '')) ? '[removido: CPF]' : m)],
  // cartões: prefixos das bandeiras + dígito verificador (Luhn), para não pegar números quaisquer
  ['cartão', /\b(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|3[47]\d{2}|6(?:011|5\d{2}))(?:[ -]?\d{4}){2}[ -]?\d{1,4}(?:[ -]?\d{3})?\b/g, (m) => {
    const d = m.replace(/\D/g, '')
    return d.length >= 13 && d.length <= 19 && luhn(d) && !/^(\d)\1+$/.test(d) ? '[removido: cartão]' : m
  }],
]
/** Tampa senhas, chaves, tokens, CPFs e cartões. Devolve o texto e quantos itens de cada tipo foram tampados. */
function redactSecrets(text) {
  const hits = {}
  let out = String(text)
  for (const [kind, re, fn] of SECRET_RULES) {
    out = out.replace(re, (...args) => {
      const repl = fn ? fn(...args) : `[removido: ${kind}]`
      if (repl !== args[0]) hits[kind] = (hits[kind] || 0) + 1
      return repl
    })
  }
  return { text: out, hits }
}

/* ============================================================
   Conversa (formato comum) → corpo da nota
   ============================================================ */
/**
 * O texto das conversas não pode virar estrutura do vault sem querer: [[algo]] viraria link (quebrado),
 * #palavra viraria tag e "> [!nota-para-ia]" fingiria ser uma instrução sua. Fora dos blocos de código,
 * esses três são neutralizados (aparecem iguais na leitura, mas não contam).
 */
function neutralize(s) {
  return s
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) => (i % 2 ? part : part.replace(/\[\[/g, '[\\[').replace(/\[!/g, '[\\!').replace(/(^|\s)#(?=[\p{L}\p{N}_])/gu, '$1\\#')))
    .join('')
}

/** Converte uma conversa no formato comum em { uuid, title, summary, body, created, updated, count, redacted } — ou null se vazia. */
function chatToNote(chat, { kind = 'claude', redact = false } = {}) {
  if (!chat || typeof chat !== 'object') return null
  const K = KINDS[kind] || KINDS.claude
  const hits = {}
  const clean = (t) => {
    if (!redact) return t
    const r = redactSecrets(t)
    for (const [k, n] of Object.entries(r.hits)) hits[k] = (hits[k] || 0) + n
    return r.text
  }
  const msgs = (Array.isArray(chat.messages) ? chat.messages : [])
    .map((m) => ({ who: (m && m.who) || K.assistant, at: m && m.at instanceof Date ? m.at : dateOf(m && m.at), text: clean(String((m && m.text) || '').trim()), files: (m && m.files) || [] }))
    .filter((m) => m.text || m.files.length)
    .map((m, i) => ({ ...m, i }))
    .sort((a, b) => (a.at && b.at ? a.at - b.at : 0) || a.i - b.i)
  if (!msgs.length) return null
  const created = chat.created || msgs.find((m) => m.at)?.at || new Date()
  const updated = chat.updated || [...msgs].reverse().find((m) => m.at)?.at || created
  const firstHuman = msgs.find((m) => m.who === 'Você')?.text || msgs[0].text
  const title = oneLine(clean(chat.title || ''), 90) || oneLine(firstHuman, 60) || 'Conversa sem título'
  const summary = oneLine(clean(chat.summary || ''), 300) || oneLine(firstHuman, 200)
  const uuid = String(chat.uuid || `${title}-${created.toISOString()}`)
  const total = Object.values(hits).reduce((s, n) => s + n, 0)
  const head = [
    `> Conversa importada do ${K.label} · ${when(created)} · ${msgs.length} mensagens.`,
    chat.url ? `> Original: ${chat.url}` : null,
    total ? `> ${total} dado(s) sensível(is) foram tampados na importação (${Object.entries(hits).map(([k, n]) => `${n} ${k}`).join(', ')}).` : null,
    '> Está na caixa de entrada: tire dela as ideias e decisões que valem uma nota (inbox_process) ou descarte (inbox_dismiss) — o original vai para _processados.',
  ].filter(Boolean)
  const parts = msgs.map((m) => {
    const h = `## ${m.who}${m.at ? ' — ' + when(m.at) : ''}`
    const files = m.files.length ? `\n\n> 📎 Anexos: ${m.files.join(', ')}` : ''
    return `${h}\n\n${neutralize(m.text)}${files}`
  })
  return { uuid, title, summary, body: head.join('\n') + '\n\n' + parts.join('\n\n') + '\n', created, updated, count: msgs.length, redacted: total, hits, folder: chat.folder, extraTags: chat.extraTags || [] }
}

/* compatibilidade com a 1ª versão (só Claude) */
const readClaudeExport = async (file) => (await readExport(file)).chats
const conversationToNote = (c) => chatToNote(c && c.chat_messages ? fromClaude(c) : c, { kind: 'claude' })

module.exports = { KINDS, readExports, readExport, readClaudeCodeSessionText, fromClaudeDesign, readClaudeCode, readClaudeCodeSession, listClaudeCodeSessions, claudeCodeRoot, chatToNote, redactSecrets, fromClaude, fromChatGPT, fromGemini, readClaudeExport, conversationToNote, day }
