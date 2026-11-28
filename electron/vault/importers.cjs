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
async function readExport(file) {
  const buf = fs.readFileSync(file)
  const files = {} // nome (minúsculo, sem pastas) → texto
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    const JSZip = require('jszip')
    const zip = await JSZip.loadAsync(buf)
    for (const f of Object.values(zip.files)) {
      if (f.dir) continue
      const base = path.posix.basename(f.name).toLowerCase()
      if (['conversations.json', 'projects.json', 'myactivity.json', 'minhaatividade.json'].includes(base) || (base.endsWith('.html') && /gemini/i.test(f.name))) files[base.endsWith('.html') ? 'gemini.html' : base] = await f.async('string')
    }
    if (!Object.keys(files).length) throw new Error('Este .zip não tem conversas que eu reconheça (conversations.json do Claude/ChatGPT ou MyActivity.json do Gemini).')
  } else files[path.basename(file).toLowerCase()] = buf.toString('utf8')

  const parse = (name) => {
    try {
      return JSON.parse(String(files[name]).replace(/^﻿/, ''))
    } catch {
      throw new Error('Não consegui ler o arquivo: ele não é um .zip nem um JSON válido de exportação.')
    }
  }
  const htmlOnly = files['gemini.html'] || (Object.keys(files).length === 1 && /\.html?$/.test(Object.keys(files)[0]))
  if (htmlOnly && !files['myactivity.json'] && !files['minhaatividade.json'])
    throw new Error('A exportação do Gemini veio em HTML. No Google Takeout, em "Minha atividade", clique em "Vários formatos" e escolha JSON; depois importe o MyActivity.json.')

  const key = Object.keys(files).find((k) => k.endsWith('.json') && k !== 'projects.json') || Object.keys(files)[0]
  let data = parse(key)
  if (!Array.isArray(data) && Array.isArray(data?.conversations)) data = data.conversations
  if (!Array.isArray(data)) throw new Error('Este arquivo não parece ser uma exportação de conversas.')

  if (data.some((c) => c && Array.isArray(c.chat_messages))) {
    const chats = data.map(fromClaude).filter(Boolean)
    if (files['projects.json']) {
      try {
        for (const p of [].concat(JSON.parse(files['projects.json']))) {
          const c = fromClaudeProject(p)
          if (c) chats.push(c)
        }
      } catch {}
    }
    return { kind: 'claude', total: data.length, chats }
  }
  if (data.some((c) => c && c.mapping && typeof c.mapping === 'object')) return { kind: 'chatgpt', total: data.length, chats: data.map(fromChatGPT).filter(Boolean) }
  if (data.some((e) => e && (e.header || e.products) && (e.title || e.safeHtmlItem))) {
    const g = data.filter((e) => /gemini|bard/i.test([e.header, ...(e.products || [])].join(' ')))
    return { kind: 'gemini', total: g.length, chats: fromGemini(g) }
  }
  if (data.length && data.some((c) => c && (c.uuid || c.id) && c.name !== undefined && c.docs)) return { kind: 'claude', total: data.length, chats: data.map(fromClaudeProject).filter(Boolean) }
  if (!data.length) return { kind: 'claude', total: 0, chats: [] }
  throw new Error('Este arquivo não parece ser a lista de conversas do Claude, do ChatGPT ou do Gemini.')
}

/* ---------- Claude ---------- */
function claudeText(m) {
  let t = ''
  if (Array.isArray(m.content) && m.content.length)
    t = m.content
      .map((c) => (!c ? '' : c.type === 'text' ? c.text || '' : c.type === 'tool_use' ? `> _(usou a ferramenta ${c.name || '?'})_` : ''))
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
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  let title = '', sessionId = path.basename(file, '.jsonl'), cwd = '', first = null, last = null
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
const SECRET_RULES = [
  ['chave privada', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ['chave de API', /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[abprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{20,}|rk_live_[A-Za-z0-9]{20,})\b/g],
  ['token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ['token', /\b(Bearer)\s+[A-Za-z0-9._~+/-]{20,}=*/g, (m, b) => `${b} [removido: token]`],
  ['senha', /\b((?:senha|password|passwd|pwd|secret|segredo|api[_-]?key|token|client[_-]?secret)\b["']?\s*[:=]\s*)(["']?)([^\s"'`,;]{4,})\2/gi, (m, k, q) => `${k}${q}[removido: senha]${q}`],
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

module.exports = { KINDS, readExport, readClaudeCode, readClaudeCodeSession, listClaudeCodeSessions, claudeCodeRoot, chatToNote, redactSecrets, fromClaude, fromChatGPT, fromGemini, readClaudeExport, conversationToNote, day }
