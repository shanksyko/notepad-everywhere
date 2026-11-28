// Núcleo dos Vaults de IA: Markdown puro no disco, no formato do Obsidian.
// Usado pelo app (processo principal do Electron) e pelo servidor MCP (agentes de IA).
// Sem dependência do Electron: só Node + yaml (+ transformers.js, carregado sob demanda, para a busca semântica).
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const YAML = require('yaml')

/* ============================================================
   Constantes do formato
   ============================================================ */
const FOLDERS = ['00-Inbox', '01-MOCs', '02-Notas', '03-Projetos', '04-Referencias', '99-Templates', '.ai']
const TYPES = ['atomic', 'moc', 'project', 'reference', 'inbox']
const STATUSES = ['draft', 'evergreen', 'archived']
const FOLDER_OF = { atomic: '02-Notas', moc: '01-MOCs', project: '03-Projetos', reference: '04-Referencias', inbox: '00-Inbox' }
const PROCESSED = '00-Inbox/_processados'
const SKIP_DIRS = new Set(['.ai', '.obsidian', '.git', '.trash', 'node_modules'])
const FM_ORDER = ['id', 'title', 'type', 'status', 'tags', 'summary', 'created', 'updated']
const AUTO_BEGIN = '<!-- auto:begin (gerado pelo Notepad Everywhere — não edite entre estas linhas) -->'
const AUTO_END = '<!-- auto:end -->'
const EMBED_MODEL = 'Xenova/multilingual-e5-small'
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const AUTO_RE = new RegExp(`${esc(AUTO_BEGIN)}[\\s\\S]*?${esc(AUTO_END)}`)

/* ============================================================
   Utilidades
   ============================================================ */
const pad = (n) => String(n).padStart(2, '0')
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const stamp = (d = new Date()) => `${today(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
const idOf = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}`
const posix = (p) => p.split(path.sep).join('/')
const stripAccents = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '')
const slugify = (s) =>
  stripAccents(String(s || 'nota'))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'nota'
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex')
const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
const sleep = (ms) => Atomics.wait(sleepBuf, 0, 0, ms)
const asArray = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map((x) => String(x).trim()).filter(Boolean)

const STOP = new Set(
  'a o e os as um uma uns umas de do da dos das em no na nos nas por para com sem que se ou mas como mais menos muito pouco ao aos à às é ser são foi era eu tu ele ela nós vós eles elas me te lhe seu sua seus suas meu minha isso isto aquilo este esta esse essa the of and or to in on for with is are was be by an at as it this that from'.split(' '),
)
function tokenize(text) {
  return stripAccents(String(text || '').toLowerCase())
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP.has(t))
}

/* ============================================================
   Markdown: frontmatter, wikilinks, tags, títulos
   ============================================================ */
function parseNote(raw) {
  raw = raw.replace(/^﻿/, '') // arquivos salvos com BOM (comum no Windows)
  let fm = {}
  let body = raw
  let fmError = null
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(raw)
  if (m) {
    try {
      const parsed = YAML.parse(m[1])
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fm = parsed
      else fmError = 'frontmatter não é um objeto'
    } catch (e) {
      fmError = 'YAML inválido: ' + String(e.message).split('\n')[0]
    }
    body = raw.slice(m[0].length)
  }
  return { fm, body, hasFrontmatter: !!m, fmError }
}

function serializeNote(fm, body) {
  const ordered = {}
  for (const k of FM_ORDER) if (fm[k] !== undefined) ordered[k] = fm[k]
  for (const k of Object.keys(fm)) if (!(k in ordered) && fm[k] !== undefined) ordered[k] = fm[k]
  if (ordered.id !== undefined) ordered.id = String(ordered.id)
  const y = YAML.stringify(ordered, { lineWidth: 0 }).trimEnd()
  return `---\n${y}\n---\n\n${String(body || '').replace(/^\s+/, '')}`.replace(/\s*$/, '\n')
}

/** remove blocos de código (links dentro deles não contam) */
const withoutCode = (s) => s.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')

const WIKILINK = /(!?)\[\[([^\[\]|#^\n]+)(#[^\[\]|\n]*)?(\|[^\[\]\n]*)?\]\]/g
function extractLinks(body) {
  const out = []
  const text = withoutCode(body)
  for (const m of text.matchAll(WIKILINK)) {
    const target = m[2].trim()
    if (!target) continue
    // trecho em volta do link: ajuda a IA a entender por que as notas se ligam
    const start = Math.max(0, m.index - 80)
    const ctx = text.slice(start, m.index + m[0].length + 80).replace(/\s+/g, ' ').trim()
    out.push({ target, heading: m[3] ? m[3].slice(1) : null, alias: m[4] ? m[4].slice(1) : null, embed: !!m[1], context: ctx })
  }
  return out
}
const extractInlineTags = (body) => [...withoutCode(body).matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]+)/gu)].map((m) => m[1]).filter((t) => !/^\d+$/.test(t))
/*
 * "Notas para a IA": observações do dono do vault escritas dentro da própria nota, num callout do Obsidian:
 *   > [!nota-para-ia] 2026-11-28
 *   > Esta nota está desatualizada; a versão nova é [[x]].
 * A IA lê e segue; não cria, não altera e não apaga esses blocos (o sistema garante isso).
 */
const ANNOT_KIND = 'nota-para-ia'
const ANNOT_RE = /^>[ \t]*\[!nota-para-ia\][+-]?([^\n]*)(?:\n|$)((?:>[^\n]*(?:\n|$))*)/gim
const maskCode = (s) => s.replace(/```[\s\S]*?```|`[^`\n]*`/g, (m) => m.replace(/[^\n]/g, ' '))
function findAnnotations(body) {
  const out = []
  for (const m of maskCode(body).matchAll(ANNOT_RE)) {
    let title = m[1].trim()
    let text = m[2]
      .split('\n')
      .map((l) => l.replace(/^>[ \t]?/, ''))
      .join('\n')
      .trim()
    if (!text) (text = title), (title = '')
    out.push({ title, text, start: m.index, end: m.index + m[0].length, raw: body.slice(m.index, m.index + m[0].length).replace(/\s*$/, '') })
  }
  return out
}
function stripAnnotations(body) {
  const a = findAnnotations(body)
  for (let i = a.length - 1; i >= 0; i--) body = body.slice(0, a[i].start) + body.slice(a[i].end)
  return body
}
/** monta o bloco de uma nota para a IA (o app usa ao adicionar pela tela) */
function annotationBlock(text, title = today()) {
  const lines = String(text).trim().split(/\r?\n/)
  return `> [!${ANNOT_KIND}] ${title}\n` + lines.map((l) => '> ' + l).join('\n')
}
/**
 * Texto vindo de um agente: blocos de "nota para a IA" que ele tenha escrito são removidos
 * e os que já existiam na nota (do dono) voltam intactos no fim.
 */
function guardAnnotations(body, keepRaw) {
  let b = stripAnnotations(String(body))
  if (keepRaw.length) b = b.replace(/\s*$/, '') + '\n\n' + keepRaw.join('\n\n') + '\n'
  return b
}

const extractHeadings = (body) => [...withoutCode(body).matchAll(/^(#{1,6})\s+(.+)$/gm)].map((m) => ({ level: m[1].length, text: m[2].trim() }))

/* ============================================================
   Embeddings (busca semântica) — modelo local, carregado só quando preciso
   ============================================================ */
// O modelo roda num processo separado (embed-worker.cjs). Agentes como o OpenBot abrem uma cópia do servidor
// por sessão: com o modelo fora do processo principal, cada cópia ocupa ~70 MB, e o processo do modelo (~450 MB)
// é encerrado depois de 90 s sem uso, devolvendo toda a memória ao sistema.
let embedderError = null
let worker = null
let reqSeq = 0
const waiting = new Map()
let idleTimer = null
function stopWorker() {
  if (!worker) return
  const w = worker
  worker = null
  try {
    w.disconnect()
  } catch {}
  setTimeout(() => {
    try {
      w.kill()
    } catch {}
  }, 2000).unref?.()
}
function getWorker() {
  if (worker) return worker
  const { fork } = require('node:child_process')
  // dentro do app (Electron), o mesmo executável roda o processo em modo Node
  const w = fork(path.join(__dirname, 'embed-worker.cjs'), [], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  w.on('message', (m) => {
    const r = waiting.get(m.id)
    if (!r) return
    waiting.delete(m.id)
    m.error ? r.reject(new Error(m.error)) : r.resolve(m.vectors)
  })
  w.on('exit', () => {
    if (worker === w) worker = null
    for (const [id, r] of waiting) (waiting.delete(id), r.reject(new Error('o processo do modelo terminou')))
  })
  w.unref?.()
  w.channel?.unref?.()
  worker = w
  return w
}
async function embedTexts(texts, cacheDir) {
  if (embedderError || !texts.length) return texts.length ? null : []
  clearTimeout(idleTimer)
  try {
    const w = getWorker()
    w.channel?.ref?.()
    const id = ++reqSeq
    const vectors = await new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject })
      w.send({ id, texts, cacheDir, model: EMBED_MODEL })
    })
    return vectors
  } catch (e) {
    // sem internet na 1ª vez, modelo corrompido etc.: a busca segue só com termos e grafo
    embedderError = String((e && e.message) || e)
    setTimeout(() => (embedderError = null), 60000).unref?.()
    return null
  } finally {
    if (!waiting.size) {
      worker?.channel?.unref?.()
      idleTimer = setTimeout(stopWorker, Number(process.env.NE_MODEL_IDLE_MS) || 90000)
      idleTimer.unref?.()
    }
  }
}
const cosine = (a, b) => {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}

/* ============================================================
   Vault
   ============================================================ */
class Vault {
  constructor(root, opts = {}) {
    this.root = path.resolve(root)
    this.name = opts.name || path.basename(this.root)
    this.modelCache = opts.modelCache || null
    this.cache = new Map() // caminho relativo → nota analisada (reaproveitada se o arquivo não mudou)
    this.notes = []
    this.scannedAt = 0
  }

  abs(rel) {
    const p = path.resolve(this.root, rel)
    if (p !== this.root && !p.startsWith(this.root + path.sep)) throw new Error('Caminho fora do vault: ' + rel)
    return p
  }
  exists() {
    return fs.existsSync(this.root) && fs.statSync(this.root).isDirectory()
  }

  /* ---------- estrutura padrão ---------- */
  scaffold() {
    for (const f of FOLDERS) fs.mkdirSync(path.join(this.root, f), { recursive: true })
    const put = (rel, content) => {
      const p = path.join(this.root, rel)
      if (!fs.existsSync(p)) fs.writeFileSync(p, content)
    }
    put('.ai/rules.md', RULES_MD)
    this.ensureAgentsFile()
    put('.ai/config.json', JSON.stringify({ format: 'notepad-everywhere-ai-vault', version: 1, embeddingModel: EMBED_MODEL, created: today() }, null, 2) + '\n')
    put('.ai/changelog.md', '# Histórico de alterações\n\nCada linha: data · quem · ação · nota — motivo.\n\n')
    put('.gitignore', '# derivado (o app recria)\n.ai/embeddings.json\n.obsidian/workspace*.json\n')
    for (const [type, body] of Object.entries(TEMPLATES)) put(`99-Templates/${type}.md`, body)
    const home = '01-MOCs/home.md'
    if (!fs.existsSync(path.join(this.root, home)))
      this._writeFile(
        home,
        serializeNote(
          { id: this.newId(), title: `Início — ${this.name}`, type: 'moc', status: 'evergreen', tags: ['home'], summary: `Mapa principal do vault ${this.name}: lista os MOCs, a caixa de entrada e as notas recentes. Comece por aqui.`, created: today(), updated: today(), covers: [] },
          `# Início — ${this.name}\n\nPonto de partida do vault. A seção abaixo é atualizada automaticamente.\n\n${AUTO_BEGIN}\n${AUTO_END}\n`,
        ),
      )
    this.scan()
    this.updateMocs({ actor: 'sistema', reason: 'vault criado' })
    this.log('sistema', 'criou o vault', null, 'estrutura padrão')
    return this
  }

  /* ---------- AGENTS.md: instruções para IAs que leem a pasta direto (Codex, Claude Code, Gemini CLI…) ---------- */
  /** Cria/atualiza o AGENTS.md (a parte das regras); a seção "Suas instruções" é sua e nunca é mexida. */
  ensureAgentsFile() {
    if (!this.exists()) return
    const p = path.join(this.root, 'AGENTS.md')
    let raw = null
    try {
      raw = fs.readFileSync(p, 'utf8')
    } catch {}
    // um AGENTS.md que não foi criado pelo app (ex.: o vault já tinha um): não mexemos
    if (raw != null && !raw.includes(OWNER_BEGIN)) return
    const mine = raw != null ? this.ownerInstructions(raw, true) : OWNER_PLACEHOLDER
    const next = agentsMd(this.name, mine)
    if (next !== raw) this._writeFile('AGENTS.md', next)
    for (const f of ['CLAUDE.md', 'GEMINI.md']) {
      const q = path.join(this.root, f)
      if (!fs.existsSync(q)) fs.writeFileSync(q, '@AGENTS.md\n')
    }
  }
  /** Suas instruções para a IA (a seção do AGENTS.md entre as marcas). */
  ownerInstructions(raw, keepPlaceholder = false) {
    if (raw == null) {
      try {
        raw = fs.readFileSync(path.join(this.root, 'AGENTS.md'), 'utf8')
      } catch {
        return ''
      }
    }
    const i = raw.indexOf(OWNER_BEGIN)
    const j = raw.indexOf(OWNER_END)
    if (i < 0 || j < i) return keepPlaceholder ? raw : raw.trim()
    const sec = raw.slice(i + OWNER_BEGIN.length, j).replace(/^\r?\n/, '').replace(/\s*$/, '')
    return keepPlaceholder ? sec : sec.replace(/<!--[\s\S]*?-->/g, '').trim()
  }
  setOwnerInstructions(text, { actor = 'usuário' } = {}) {
    return this.withLock(() => {
      this.ensureAgentsFile()
      const p = path.join(this.root, 'AGENTS.md')
      const raw = fs.readFileSync(p, 'utf8')
      if (!raw.includes(OWNER_BEGIN)) throw new Error('O AGENTS.md deste vault não foi criado pelo app; edite-o direto na pasta.')
      this._writeFile('AGENTS.md', agentsMd(this.name, String(text).replace(/\s*$/, '') || OWNER_PLACEHOLDER), actor)
      this.log(actor, 'atualizou as instruções para a IA (AGENTS.md)', null, '')
      return this.ownerInstructions()
    })
  }

  /* ---------- leitura do disco ---------- */
  scan() {
    const files = []
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
          walk(path.join(dir, e.name))
        } else if (e.isFile() && e.name.toLowerCase().endsWith('.md') && !(dir === this.root && AGENT_FILES.has(e.name.toLowerCase()))) files.push(path.join(dir, e.name))
      }
    }
    if (this.exists()) walk(this.root)
    const seen = new Set()
    const notes = []
    for (const f of files) {
      const rel = posix(path.relative(this.root, f))
      seen.add(rel)
      const st = fs.statSync(f)
      let n = this.cache.get(rel)
      if (!n || n.mtimeMs !== st.mtimeMs || n.size !== st.size) {
        n = this._analyze(rel, fs.readFileSync(f, 'utf8'), st)
        this.cache.set(rel, n)
      }
      notes.push(n)
    }
    for (const k of [...this.cache.keys()]) if (!seen.has(k)) this.cache.delete(k)
    this.notes = notes
    this._resolveLinks()
    this.scannedAt = Date.now()
    return notes
  }

  _analyze(rel, raw, st) {
    const { fm, body, hasFrontmatter, fmError } = parseNote(raw)
    const base = path.posix.basename(rel, '.md')
    const folder = path.posix.dirname(rel)
    const top = rel.split('/')[0]
    const guessedType = Object.entries(FOLDER_OF).find(([, f]) => f === top)?.[0] || 'atomic'
    const tags = [...new Set([...asArray(fm.tags), ...extractInlineTags(body)].map((t) => t.replace(/^#/, '')))]
    // texto "próprio" da nota: sem a seção automática dos MOCs (que só repete resumos de outras notas)
    const annots = findAnnotations(body)
    const own = stripAnnotations(body).replace(AUTO_RE, '')
    return {
      path: rel,
      folder: folder === '.' ? '' : folder,
      slug: base,
      id: fm.id != null ? String(fm.id) : null,
      title: fm.title ? String(fm.title) : extractHeadings(body)[0]?.text || base,
      type: TYPES.includes(fm.type) ? fm.type : guessedType,
      status: STATUSES.includes(fm.status) ? fm.status : fm.status ? String(fm.status) : null,
      tags,
      summary: fm.summary ? String(fm.summary).trim() : '',
      created: fm.created ? String(fm.created) : null,
      updated: fm.updated ? String(fm.updated) : null,
      aliases: asArray(fm.aliases),
      covers: asArray(fm.covers),
      fm,
      hasFrontmatter,
      fmError,
      body,
      own,
      annotations: annots.map((a) => ({ title: a.title, text: a.text })),
      annotationsRaw: annots.map((a) => a.raw),
      headings: extractHeadings(own),
      rawLinks: extractLinks(body),
      words: tokenize(own).length,
      mtimeMs: st.mtimeMs,
      size: st.size,
      isTemplate: rel.startsWith('99-Templates/'),
      isProcessed: rel.startsWith(PROCESSED + '/'),
      hash: sha1(raw),
    }
  }

  /** Resolve [[alvo]] como o Obsidian: nome do arquivo, caminho, título ou apelido (sem diferenciar maiúsculas). */
  _resolveLinks() {
    const key = (s) => stripAccents(String(s).toLowerCase().trim()).replace(/\.md$/, '')
    const map = new Map()
    const add = (k, n) => {
      const kk = key(k)
      if (kk && !map.has(kk)) map.set(kk, n)
    }
    const live = this.notes.filter((n) => !n.isTemplate)
    for (const n of live) add(n.path, n)
    for (const n of live) add(n.slug, n)
    for (const n of live) add(n.title, n)
    for (const n of live) for (const a of n.aliases) add(a, n)
    this.lookup = map
    for (const n of this.notes) {
      n.links = []
      n.broken = []
      for (const l of n.rawLinks) {
        const t = map.get(key(l.target)) || map.get(key(l.target.split('/').pop()))
        // a mesma nota citada várias vezes conta como uma ligação (fica o primeiro trecho)
        if (t && t !== n) {
          if (!n.links.some((x) => x.path === t.path)) n.links.push({ path: t.path, context: l.context })
        }
        else if (!t && !n.isTemplate) n.broken.push(l.target)
      }
      n.backlinks = []
    }
    for (const n of this.notes) for (const l of n.links) this.byPath(l.path)?.backlinks.push({ path: n.path, context: l.context })
  }

  byPath(p) {
    return this.notes.find((n) => n.path === p)
  }
  /** Acha uma nota por caminho, nome do arquivo, título, apelido ou id. */
  find(ref) {
    if (!ref) return null
    if (this.scannedAt === 0) this.scan()
    const r = String(ref).replace(/^\[\[|\]\]$/g, '').split('|')[0].split('#')[0].trim()
    const key = stripAccents(r.toLowerCase()).replace(/\.md$/, '')
    return this.lookup.get(key) || this.notes.find((n) => n.id === r) || this.lookup.get(key.split('/').pop()) || null
  }
  need(ref) {
    const n = this.find(ref)
    if (!n) throw new Error(`Nota não encontrada: "${ref}". Use note_search para achar o nome certo.`)
    return n
  }
  /** notas "de verdade": fora dos modelos e da pasta de processados */
  live() {
    return this.notes.filter((n) => !n.isTemplate && !n.isProcessed)
  }

  /* ---------- escrita ---------- */
  newId() {
    const used = new Set(this.notes.map((n) => n.id))
    const d = new Date()
    let id = idOf(d)
    while (used.has(id)) {
      d.setMinutes(d.getMinutes() + 1)
      id = idOf(d)
    }
    return id
  }
  /**
   * Grava um arquivo de forma atômica. Com "actor", guarda antes a versão anterior em .ai/versions
   * (para você poder ver e restaurar o que existia antes de uma alteração — sua, de um agente ou do sistema).
   */
  _writeFile(rel, content, actor) {
    const p = this.abs(rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    if (actor) this.snapshot(rel, actor, content)
    const tmp = p + '.tmp-' + process.pid
    fs.writeFileSync(tmp, content)
    // No Windows, trocar um arquivo que outro processo (outro agente, o app, o Obsidian, o antivírus)
    // está lendo naquele instante falha com EPERM/EBUSY por alguns milissegundos: tenta de novo.
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, p)
        return
      } catch (e) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i >= 40) {
          try {
            fs.unlinkSync(tmp)
          } catch {}
          throw e
        }
        sleep(15 + i * 10)
      }
    }
  }

  /**
   * Trava entre processos (vários agentes + o app no mesmo vault): só um escreve por vez.
   * Reentrante dentro do mesmo processo. Uma trava esquecida (processo que morreu) expira em 15 s.
   */
  withLock(fn) {
    if (this._lockDepth) {
      this._lockDepth++
      try {
        return fn()
      } finally {
        this._lockDepth--
      }
    }
    const lock = path.join(this.root, '.ai', 'write.lock')
    fs.mkdirSync(path.dirname(lock), { recursive: true })
    const t0 = Date.now()
    for (let i = 0; ; i++) {
      try {
        fs.writeFileSync(lock, `${process.pid} ${new Date().toISOString()}`, { flag: 'wx' })
        break
      } catch (e) {
        if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EBUSY') throw e
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 15000) fs.unlinkSync(lock)
        } catch {}
        if (Date.now() - t0 > 30000) throw new Error('O vault está ocupado por outra gravação há mais de 30 s. Tente de novo.')
        sleep(10 + Math.min(100, i * 5))
      }
    }
    this._lockDepth = 1
    try {
      return fn()
    } finally {
      this._lockDepth = 0
      try {
        fs.unlinkSync(lock)
      } catch {}
    }
  }
  /* ---------- versões ---------- */
  _versionsDir(rel) {
    return path.join(this.root, '.ai', 'versions', ...rel.replace(/\.md$/i, '').split('/'))
  }
  /** Guarda o conteúdo atual de "rel" antes de ele ser trocado por "next" (se for diferente). */
  snapshot(rel, actor, next) {
    let before
    try {
      before = fs.readFileSync(this.abs(rel), 'utf8')
    } catch {
      return null
    }
    if (next != null && before === next) return null
    const dir = this._versionsDir(rel)
    fs.mkdirSync(dir, { recursive: true })
    const d = new Date()
    let id = `${idOf(d)}${pad(d.getSeconds())}${String(d.getMilliseconds()).padStart(3, '0')}`
    for (let i = 2; fs.existsSync(path.join(dir, id + '.md')); i++) id = id.replace(/-\d+$/, '') + '-' + i
    fs.writeFileSync(path.join(dir, id + '.md'), before)
    fs.appendFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({ id, at: d.toISOString(), replacedBy: String(actor || 'desconhecido'), size: before.length }) + '\n')
    // guarda as 40 mais recentes de cada nota
    const all = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort()
    for (const f of all.slice(0, Math.max(0, all.length - 40))) fs.rmSync(path.join(dir, f), { force: true })
    return id
  }
  /** Versões anteriores de uma nota, da mais recente para a mais antiga. */
  versions(ref) {
    this.scan()
    const rel = this.find(ref)?.path || String(ref)
    const dir = this._versionsDir(rel)
    let log = []
    try {
      log = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    } catch {}
    return log.filter((v) => fs.existsSync(path.join(dir, v.id + '.md'))).reverse().map((v) => ({ ...v, note: rel }))
  }
  readVersion(ref, id) {
    const rel = this.find(ref)?.path || String(ref)
    if (!/^[\w-]+$/.test(String(id))) throw new Error('Versão inválida.')
    const f = path.join(this._versionsDir(rel), id + '.md')
    if (!fs.existsSync(f)) throw new Error(`Versão "${id}" não encontrada para ${rel}. Use note_versions para ver as que existem.`)
    return fs.readFileSync(f, 'utf8')
  }
  /** Volta a nota para uma versão anterior (a versão atual também é guardada, então dá para desfazer). */
  restoreVersion(ref, id, { actor = 'usuário', reason = '' } = {}) {
    return this.withLock(() => {
      this.scan()
      const rel = this.find(ref)?.path || String(ref)
      const content = this.readVersion(rel, id)
      this._writeFile(rel, content, actor)
      this.log(actor, 'restaurou uma versão anterior de', rel, `versão ${id}${reason ? ': ' + reason : ''}`)
      this.refresh()
      return this.byPath(rel) ? this.brief(this.byPath(rel)) : { path: rel }
    })
  }

  _uniquePath(folder, slug) {
    let rel = `${folder}/${slug}.md`
    for (let i = 2; fs.existsSync(this.abs(rel)); i++) rel = `${folder}/${slug}-${i}.md`
    return rel
  }
  log(actor, action, notePath, reason) {
    const p = path.join(this.root, '.ai', 'changelog.md')
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const ref = notePath ? ` [[${path.posix.basename(notePath, '.md')}]]` : ''
    fs.appendFileSync(p, `- ${stamp()} · ${actor || 'desconhecido'} · ${action}${ref}${reason ? ' — ' + String(reason).replace(/\s+/g, ' ').trim() : ''}\n`)
  }

  /**
   * Cria ou altera uma nota respeitando o padrão (frontmatter completo, pasta pelo tipo, id único).
   * mode: create | replace (troca o corpo) | append (acrescenta ao corpo) | meta (só o frontmatter)
   */
  writeNote(input, { actor = 'usuário', reason = '' } = {}) {
    this.scan()
    const mode = input.mode || (input.note ? 'replace' : 'create')
    const existing = input.note ? this.need(input.note) : null
    if (mode !== 'create' && !existing) throw new Error('Para alterar uma nota, informe "note".')
    if (existing && existing.isTemplate) throw new Error('Os modelos em 99-Templates não são alterados por aqui.')
    const type = input.type || existing?.type || 'atomic'
    if (!TYPES.includes(type)) throw new Error(`Tipo inválido "${type}". Use: ${TYPES.join(', ')}.`)
    const status = input.status || existing?.status || (type === 'inbox' ? 'draft' : 'draft')
    if (!STATUSES.includes(status)) throw new Error(`Status inválido "${status}". Use: ${STATUSES.join(', ')}.`)
    const title = String(input.title || existing?.title || '').trim()
    if (!title) throw new Error('Toda nota precisa de "title".')
    if (!existing && !input.allowDuplicate) {
      const twin = this.live().find((n) => slugify(n.title) === slugify(title))
      if (twin) throw new Error(`Já existe uma nota com esse título: [[${twin.slug}]]. Altere-a (informe "note") ou escolha um título que diga o que esta tem de diferente.`)
    }
    const summary = String(input.summary ?? existing?.summary ?? '').trim()
    if (!summary && type !== 'inbox') throw new Error('Toda nota (exceto inbox) precisa de "summary": 1–2 frases densas que permitam decidir se vale ler a nota inteira.')
    const tags = input.tags ? asArray(input.tags).map((t) => slugify(t.replace(/^#/, ''))) : existing?.tags.filter((t) => asArray(existing.fm.tags).includes(t)) || []

    const fm = {
      ...(existing ? existing.fm : {}),
      ...(input.extra || {}),
      id: existing?.id || this.newId(),
      title,
      type,
      status,
      tags,
      summary,
      created: existing?.created || today(),
      updated: today(),
    }
    if (type === 'moc' && input.covers) fm.covers = asArray(input.covers).map(slugify)
    let body = input.body != null ? String(input.body) : existing ? existing.body : ''
    if (existing && mode === 'append') body = existing.body.replace(/\s*$/, '') + '\n\n' + String(input.body || '').trim() + '\n'
    if (existing && mode === 'meta') body = existing.body
    if (!existing && !body.trim()) body = (TEMPLATE_BODIES[type] || '').replace(/\{\{title\}\}/g, title)
    if (type === 'moc' && !body.includes(AUTO_BEGIN)) body = body.replace(/\s*$/, '') + `\n\n${AUTO_BEGIN}\n${AUTO_END}\n`

    if (String(actor).startsWith('agente:')) body = guardAnnotations(body, existing ? existing.annotationsRaw : [])
    const rel = existing ? existing.path : this._uniquePath(input.folder || FOLDER_OF[type], slugify(input.slug || title))
    this._writeFile(rel, serializeNote(fm, body), actor)
    this.log(actor, existing ? (mode === 'append' ? 'acrescentou em' : mode === 'meta' ? 'atualizou os metadados de' : 'reescreveu') : `criou (${type})`, rel, reason)
    this.refresh()
    return this.byPath(rel)
  }

  /** Depois de qualquer alteração: MOCs e índice da IA são atualizados (sem poluir o histórico). */
  refresh() {
    if (this._batch) return
    this.updateMocs({ silent: true })
  }

  /** Liga duas notas: acrescenta [[destino]] na seção "Relacionadas" da origem (sem duplicar). */
  link(fromRef, toRef, { actor = 'usuário', reason = '' } = {}) {
    this.scan()
    const a = this.need(fromRef)
    const b = this.need(toRef)
    if (a === b) throw new Error('Não dá para ligar uma nota a ela mesma.')
    if (a.links.some((l) => l.path === b.path)) return { changed: false, from: a.path, to: b.path }
    const line = `- [[${b.slug}]]${reason ? ' — ' + String(reason).replace(/\s+/g, ' ').trim() : b.summary ? ' — ' + b.summary : ''}`
    let body = a.body
    const h = /^##\s+Relacionadas\s*$/im.exec(body)
    if (h) {
      const after = body.slice(h.index + h[0].length)
      const next = /^##\s/m.exec(after)
      const at = h.index + h[0].length + (next ? next.index : after.length)
      body = body.slice(0, at).replace(/\s*$/, '') + '\n' + line + '\n' + (next ? '\n' + body.slice(at) : '')
    } else body = body.replace(/\s*$/, '') + `\n\n## Relacionadas\n\n${line}\n`
    this._writeFile(a.path, serializeNote({ ...a.fm, updated: today() }, body), actor)
    this.log(actor, 'ligou', a.path, `→ [[${b.slug}]]${reason ? ': ' + reason : ''}`)
    this.refresh()
    return { changed: true, from: a.path, to: b.path }
  }

  /** Move/renomeia uma nota e corrige os [[links]] que apontavam para ela. */
  move(ref, { folder, slug, actor = 'usuário', reason = '' } = {}) {
    this.scan()
    const n = this.need(ref)
    const dest = this._uniquePath(folder ?? n.folder, slugify(slug || n.slug))
    if (dest === n.path) return n
    const oldSlug = n.slug
    fs.mkdirSync(path.dirname(this.abs(dest)), { recursive: true })
    fs.renameSync(this.abs(n.path), this.abs(dest))
    // as versões guardadas acompanham a nota
    try {
      const from = this._versionsDir(n.path), to = this._versionsDir(dest)
      if (fs.existsSync(from) && !fs.existsSync(to)) (fs.mkdirSync(path.dirname(to), { recursive: true }), fs.renameSync(from, to))
    } catch {}
    const newSlug = path.posix.basename(dest, '.md')
    if (newSlug !== oldSlug) {
      const re = new RegExp(`(\\[\\[)(${oldSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?=[\\]|#])`, 'gi')
      for (const b of n.backlinks) {
        const p = this.abs(b.path)
        const raw = fs.readFileSync(p, 'utf8')
        const fixed = raw.replace(re, `$1${newSlug}`)
        // (MOCs: o link costuma estar na seção automática, que é refeita — não vale guardar versão)
        if (fixed !== raw) this._writeFile(b.path, fixed, this.byPath(b.path)?.type === 'moc' ? undefined : actor)
      }
    }
    this.log(actor, 'moveu', dest, `${n.path} → ${dest}${reason ? ': ' + reason : ''}`)
    this.refresh()
    return this.byPath(dest)
  }

  /** Arquiva (status archived) — o sistema nunca apaga notas. */
  archive(ref, opts = {}) {
    const n = this.need(ref)
    return this.writeNote({ note: n.path, status: 'archived', mode: 'meta' }, { actor: opts.actor, reason: opts.reason || 'arquivada' })
  }

  /* ---------- caixa de entrada ---------- */
  /** Itens da caixa de entrada (os mais antigos primeiro). Com muitas conversas importadas, use offset/limit. */
  inbox({ offset = 0, limit = Infinity, bodyChars = 4000, folder } = {}) {
    this.scan()
    const all = this.live()
      .filter((n) => n.path.startsWith((folder || '00-Inbox').replace(/\/$/, '') + '/') && n.path.startsWith('00-Inbox/'))
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path))
    const items = all.slice(offset, offset + limit).map((n) => ({ ...this.brief(n), body: n.body.slice(0, bodyChars), words: n.words, ageDays: Math.floor((Date.now() - n.mtimeMs) / 86400000) }))
    return { total: all.length, offset, items }
  }
  /**
   * Descarta itens da caixa de entrada sem criar nota: vão para 00-Inbox/_processados (nada é apagado),
   * marcados com "discarded" no frontmatter.
   */
  dismissInbox(items, { actor = 'usuário', reason = '' } = {}) {
    this.scan()
    const done = [], skipped = []
    this._batch = true
    try {
      for (const ref of [].concat(items || [])) {
        const n = this.find(ref)
        if (!n || !n.path.startsWith('00-Inbox/') || n.isProcessed) {
          skipped.push(String(ref))
          continue
        }
        this._writeFile(n.path, serializeNote({ ...n.fm, discarded: today() }, n.body), actor)
        const dest = this._uniquePath(PROCESSED, n.slug)
        fs.mkdirSync(path.dirname(this.abs(dest)), { recursive: true })
        fs.renameSync(this.abs(n.path), this.abs(dest))
        try {
          const from = this._versionsDir(n.path), to = this._versionsDir(dest)
          if (fs.existsSync(from) && !fs.existsSync(to)) (fs.mkdirSync(path.dirname(to), { recursive: true }), fs.renameSync(from, to))
        } catch {}
        done.push(dest)
        if (done.length % 100 === 0) this._touchLock()
      }
    } finally {
      this._batch = false
    }
    if (done.length) {
      this.log(actor, `descartou ${done.length} item(ns) da inbox`, done.length === 1 ? done[0] : null, reason || 'sem nota (movido para _processados)')
      this.refresh()
    }
    return { dismissed: done.length, skipped, paths: done }
  }
  /** Captura rápida: joga um texto bruto na caixa de entrada. */
  capture(text, { title, source, actor = 'usuário' } = {}) {
    const t = String(title || String(text).split('\n')[0].slice(0, 60) || 'Captura').trim()
    return this.writeNote({ type: 'inbox', title: t, summary: '', tags: [], body: String(text) + (source ? `\n\nFonte: ${source}\n` : '\n'), extra: source ? { source } : undefined }, { actor, reason: 'captura rápida' })
  }
  /**
   * Processa um item da caixa de entrada: cria a nota estruturada (escrita pela IA ou pelo usuário),
   * liga às notas indicadas e move o original para 00-Inbox/_processados (nada é apagado).
   */
  processInbox(itemRef, note, { actor = 'usuário', reason = '' } = {}) {
    this.scan()
    const item = this.need(itemRef)
    if (!item.path.startsWith('00-Inbox/') || item.isProcessed) throw new Error(`"${itemRef}" não está na caixa de entrada.`)
    if (!note.type || note.type === 'inbox') note.type = 'atomic'
    const created = this.writeNote({ ...note, extra: { ...(note.extra || {}), from_inbox: item.slug } }, { actor, reason: reason || `a partir da inbox [[${item.slug}]]` })
    for (const l of asArray(note.links)) {
      try {
        this.link(created.path, l, { actor, reason: 'conexão sugerida ao processar a inbox' })
      } catch {
        /* link para nota inexistente: fica registrado no texto, não quebra o processamento */
      }
    }
    this.move(item.path, { folder: PROCESSED, actor, reason: `processada em [[${created.slug}]]` })
    this.scan()
    return this.byPath(created.path)
  }

  /**
   * Importa conversas de IAs (Claude, Claude Code, ChatGPT, Gemini) para a inbox — uma nota por conversa.
   * "chats" vem de importers.cjs (formato comum); conversas cruas do Claude também são aceitas.
   * Pode rodar de novo com uma exportação mais nova: iguais são puladas, as que continuaram são atualizadas
   * e as já processadas/descartadas (em _processados) não voltam. redact: tampa senhas, chaves, CPF, cartões.
   */
  importConversations(chats, { actor = 'usuário', kind = 'claude', redact = false } = {}) {
    const { KINDS, chatToNote, fromClaude, day } = require('./importers.cjs')
    if (!Array.isArray(chats)) throw new Error('A importação espera a lista de conversas.')
    const K = KINDS[kind] || KINDS.claude
    this.scan()
    const keyOf = (src, id) => `${src}|${id}`
    const bySource = new Map()
    for (const n of this.notes) if (n.fm.source_id != null) bySource.set(keyOf(n.fm.source || 'claude.ai', n.fm.source_id), n)
    const used = new Set(this.notes.map((n) => n.id))
    const r = { kind, total: chats.length, created: 0, updated: 0, unchanged: 0, processed: 0, empty: 0, redacted: 0, folder: K.folder, first: null }
    this._batch = true
    try {
      chats.forEach((c, i) => {
        if (i % 100 === 99) this._touchLock()
        const conv = chatToNote(c && Array.isArray(c.chat_messages) ? fromClaude(c) : c, { kind, redact })
        if (!conv) return r.empty++
        r.redacted += conv.redacted
        const key = keyOf(K.source, conv.uuid)
        const prev = bySource.get(key)
        const meta = { source: K.source, source_id: conv.uuid, source_updated: conv.updated.toISOString(), messages: conv.count }
        if (conv.redacted) meta.redacted = conv.redacted
        if (prev) {
          if (prev.isProcessed) return r.processed++
          if (String(prev.fm.source_updated || '') >= meta.source_updated) return r.unchanged++
          this._writeFile(prev.path, serializeNote({ ...prev.fm, ...meta, summary: prev.summary || conv.summary, updated: day(conv.updated) }, conv.body), actor)
          r.updated++
          return
        }
        const d = new Date(conv.created)
        let id = idOf(d)
        while (used.has(id)) (d.setMinutes(d.getMinutes() + 1), (id = idOf(d)))
        used.add(id)
        const tags = [...new Set([...K.tags, ...conv.extraTags.map(slugify)])]
        const fm = { id, title: conv.title, type: 'inbox', status: 'draft', tags, summary: conv.summary, created: day(conv.created), updated: day(conv.updated), ...meta }
        const rel = this._uniquePath(conv.folder || K.folder, `${day(conv.created)}-${slugify(conv.title).slice(0, 60)}`)
        this._writeFile(rel, serializeNote(fm, conv.body))
        bySource.set(key, { fm, isProcessed: false, path: rel, summary: conv.summary })
        r.first = r.first || rel
        r.created++
      })
    } finally {
      this._batch = false
    }
    if (r.created || r.updated) {
      this.log(actor, `importou conversas do ${K.label}: ${r.created} nova(s), ${r.updated} atualizada(s)`, null, `em ${K.folder}${r.redacted ? ` · ${r.redacted} dado(s) sensível(is) tampado(s)` : ''}`)
      this.refresh()
    }
    return r
  }
  /** Mantém a trava "viva" durante uma gravação longa (senão outro processo a acharia esquecida após 15 s). */
  _touchLock() {
    try {
      const t = new Date()
      fs.utimesSync(path.join(this.root, '.ai', 'write.lock'), t, t)
    } catch {}
  }

  /* ---------- MOCs ---------- */
  /** Recria a seção automática de cada MOC: notas com as tags que ele cobre (campo covers, ou as tags dele). */
  updateMocs({ actor = 'sistema', reason = '', silent = false } = {}) {
    this.scan()
    const live = this.live()
    const changed = []
    const line = (n) => `- [[${n.slug}]] — ${n.summary || '(sem resumo)'}`
    for (const moc of live.filter((n) => n.type === 'moc')) {
      let list
      if (moc.slug === 'home') {
        const mocs = live.filter((n) => n.type === 'moc' && n !== moc)
        const inbox = live.filter((n) => n.path.startsWith('00-Inbox/'))
        const projects = live.filter((n) => n.type === 'project' && n.status !== 'archived')
        const recent = live.filter((n) => n.type !== 'moc' && !n.path.startsWith('00-Inbox/')).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 10)
        list = [
          '## Mapas de conteúdo',
          mocs.length ? mocs.map(line).join('\n') : '_Nenhum MOC além deste._',
          '',
          '## Projetos ativos',
          projects.length ? projects.map(line).join('\n') : '_Nenhum projeto ativo._',
          '',
          `## Caixa de entrada (${inbox.length})`,
          inbox.length ? inbox.slice(0, 25).map((n) => `- [[${n.slug}]]`).join('\n') + (inbox.length > 25 ? `\n- _…e mais ${inbox.length - 25} na pasta 00-Inbox._` : '') : '_Vazia._',
          '',
          '## Notas recentes',
          recent.length ? recent.map(line).join('\n') : '_Ainda não há notas._',
        ].join('\n')
      } else {
        const covers = moc.covers.length ? moc.covers : moc.tags
        const items = live.filter((n) => n.type !== 'moc' && n.status !== 'archived' && n.tags.some((t) => covers.includes(t))).sort((a, b) => a.title.localeCompare(b.title, 'pt'))
        list = `## Notas (tags: ${covers.map((t) => '#' + t).join(', ') || 'nenhuma — defina "covers" no frontmatter'})\n\n` + (items.length ? items.map(line).join('\n') : '_Nenhuma nota com essas tags ainda._')
      }
      const block = `${AUTO_BEGIN}\n${list}\n${AUTO_END}`
      const re = new RegExp(`${AUTO_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${AUTO_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
      const body = re.test(moc.body) ? moc.body.replace(re, block) : moc.body.replace(/\s*$/, '') + '\n\n' + block + '\n'
      if (body !== moc.body) {
        this._writeFile(moc.path, serializeNote({ ...moc.fm, updated: today() }, body))
        changed.push(moc.path)
      }
    }
    if (changed.length && !silent) this.log(actor, `atualizou ${changed.length} MOC(s)`, null, reason || changed.join(', '))
    this.scan()
    this.writeIndex()
    return changed
  }

  /* ---------- índice para a IA (.ai/index.json e .ai/graph.json) ---------- */
  brief(n) {
    const b = { id: n.id, title: n.title, path: n.path, link: `[[${n.slug}]]`, type: n.type, status: n.status, tags: n.tags, summary: n.summary, updated: n.updated }
    if (n.annotations?.length) b.notesForAI = n.annotations.map((a) => (a.title ? a.title + ': ' : '') + a.text.slice(0, 500))
    return b
  }
  writeIndex() {
    const live = this.live()
    const index = {
      vault: this.name,
      generated: new Date().toISOString(),
      notes: live.map((n) => ({ ...this.brief(n), links: n.links.map((l) => l.path), backlinks: n.backlinks.map((b) => b.path), words: n.words })),
    }
    const graph = {
      nodes: live.map((n) => ({ id: n.path, title: n.title, type: n.type, tags: n.tags })),
      edges: live.flatMap((n) => n.links.filter((l) => this.byPath(l.path) && !this.byPath(l.path).isTemplate).map((l) => ({ from: n.path, to: l.path }))),
    }
    fs.mkdirSync(path.join(this.root, '.ai'), { recursive: true })
    this._writeFile('.ai/index.json', JSON.stringify(index, null, 1) + '\n')
    this._writeFile('.ai/graph.json', JSON.stringify(graph, null, 1) + '\n')
    return index
  }

  /* ---------- grafo ---------- */
  neighbors(n) {
    const s = new Set([...n.links.map((l) => l.path), ...n.backlinks.map((b) => b.path)])
    return [...s].map((p) => this.byPath(p)).filter((x) => x && !x.isTemplate)
  }
  traverse(ref, depth = 1) {
    this.scan()
    const start = this.need(ref)
    depth = Math.max(1, Math.min(2, Number(depth) || 1))
    const dist = new Map([[start.path, 0]])
    const via = new Map()
    let frontier = [start]
    for (let d = 1; d <= depth; d++) {
      const next = []
      for (const n of frontier)
        for (const m of this.neighbors(n))
          if (!dist.has(m.path)) {
            dist.set(m.path, d)
            via.set(m.path, n.path)
            next.push(m)
          }
      frontier = next
    }
    const nodes = [...dist.keys()].map((p) => {
      const n = this.byPath(p)
      return { ...this.brief(n), distance: dist.get(p), via: via.get(p) || null }
    })
    const set = new Set(dist.keys())
    const edges = []
    for (const p of set) for (const l of this.byPath(p).links) if (set.has(l.path)) edges.push({ from: p, to: l.path, context: l.context })
    return { start: start.path, depth, nodes: nodes.sort((a, b) => a.distance - b.distance), edges }
  }

  /* ---------- escopo ---------- */
  inScope(scope) {
    const live = this.live()
    if (!scope || scope.kind === 'vault' || !scope.kind) return live
    if (scope.kind === 'folder') {
      const f = String(scope.folder || '').replace(/\/+$/, '')
      return live.filter((n) => n.path.startsWith(f + '/'))
    }
    if (scope.kind === 'note') {
      const n = this.need(scope.note)
      const keep = new Set([n.path, ...this.neighbors(n).map((m) => m.path)])
      return live.filter((x) => keep.has(x.path))
    }
    return live
  }

  /* ---------- busca híbrida ---------- */
  /**
   * Trechos de cada nota que viram vetores: o começo (título, resumo, tags e início do texto) e, em notas longas
   * (ex.: conversas importadas), até 7 trechos espalhados pelo resto — assim o que foi dito no fim também é achado.
   */
  _passages(n) {
    const own = n.own.replace(/\s+/g, ' ').trim()
    const out = [`passage: ${n.title}. ${n.summary} ${n.tags.join(' ')}\n${own.slice(0, 1200)}`]
    const rest = own.slice(1200)
    if (rest.length > 200) {
      const size = 1200
      const count = Math.min(7, Math.ceil(rest.length / size))
      const step = Math.max(size, Math.floor((rest.length - size) / Math.max(1, count - 1)))
      for (let i = 0; i < count; i++) {
        const at = Math.min(i * step, Math.max(0, rest.length - size))
        out.push(`passage: ${n.title}. ${rest.slice(at, at + size)}`)
      }
    }
    return out
  }
  async ensureEmbeddings(notes = this.live()) {
    const file = path.join(this.root, '.ai', 'embeddings.json')
    let store = { model: EMBED_MODEL, items: {} }
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (s.model === EMBED_MODEL) store = s
    } catch {}
    const todo = []
    for (const n of notes) {
      const ps = this._passages(n)
      const hash = sha1(ps.join('\n'))
      const it = store.items[n.path]
      if (!it || it.hash !== hash) todo.push({ n, ps, hash })
    }
    const save = () => {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(store))
    }
    if (todo.length) {
      const total = todo.reduce((s, t) => s + t.ps.length, 0)
      let done = 0
      const report = (d) => {
        try {
          this.onEmbedProgress && this.onEmbedProgress({ vault: this.name, done: d, total, notes: todo.length })
        } catch {}
      }
      report(0)
      // em lotes, gravando a cada lote: uma indexação longa interrompida não recomeça do zero
      for (let i = 0; i < todo.length; ) {
        const batch = []
        let size = 0
        while (i < todo.length && (size === 0 || size + todo[i].ps.length <= 48)) (batch.push(todo[i]), (size += todo[i].ps.length), i++)
        const vecs = await embedTexts(batch.flatMap((t) => t.ps), this.modelCache)
        if (!vecs) {
          report(total)
          return null
        }
        let k = 0
        for (const t of batch) {
          const v = vecs.slice(k, k + t.ps.length)
          k += t.ps.length
          store.items[t.n.path] = { hash: t.hash, v: v[0], ...(v.length > 1 ? { c: v.slice(1) } : {}) }
        }
        done += size
        report(done)
        if (todo.length > batch.length) save()
      }
      const live = new Set(this.notes.map((n) => n.path))
      for (const k of Object.keys(store.items)) if (!live.has(k)) delete store.items[k]
      save()
    }
    return store
  }

  /**
   * Busca híbrida: lexical (BM25 em título, tags, resumo e texto) + semântica (embeddings locais)
   * + grafo (notas ligadas aos melhores resultados ganham um bônus). Devolve resumos, não o texto inteiro.
   */
  async search(query, { scope, limit = 8, semantic = true, types } = {}) {
    this.scan()
    let notes = this.inScope(scope).filter((n) => !types || types.includes(n.type))
    const q = tokenize(query)
    const reasons = new Map()
    const why = (p, r) => reasons.set(p, [...(reasons.get(p) || []), r])

    // BM25
    const docs = notes.map((n) => [...tokenize(n.title), ...tokenize(n.title), ...tokenize(n.title), ...n.tags.flatMap((t) => tokenize(t)), ...n.tags.flatMap((t) => tokenize(t)), ...tokenize(n.summary), ...tokenize(n.summary), ...tokenize(n.own)])
    const avg = docs.reduce((s, d) => s + d.length, 0) / Math.max(1, docs.length)
    const df = new Map()
    for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1)
    const lex = new Map()
    docs.forEach((d, i) => {
      const tf = new Map()
      for (const t of d) tf.set(t, (tf.get(t) || 0) + 1)
      let s = 0
      for (const t of new Set(q)) {
        const f = tf.get(t)
        if (!f) continue
        const idf = Math.log(1 + (docs.length - df.get(t) + 0.5) / (df.get(t) + 0.5))
        s += (idf * f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (d.length / avg)))
      }
      if (s > 0) lex.set(notes[i].path, s)
    })
    const maxLex = Math.max(0, ...lex.values())
    // frase exata no título vale muito
    const ql = stripAccents(query.toLowerCase())
    for (const n of notes) if (ql.length > 2 && stripAccents(n.title.toLowerCase()).includes(ql)) lex.set(n.path, (lex.get(n.path) || 0) + maxLex + 1)

    // semântica
    const sem = new Map()
    let semanticUsed = false
    if (semantic && query.trim()) {
      const store = await this.ensureEmbeddings(this.live())
      const qv = store && (await embedTexts([`query: ${query}`], this.modelCache))
      if (qv) {
        semanticUsed = true
        for (const n of notes) {
          const it = store.items[n.path]
          // nota longa: vale o trecho mais parecido com a pergunta
          if (it) sem.set(n.path, Math.max(cosine(qv[0], it.v), ...(it.c || []).map((c) => cosine(qv[0], c))))
        }
      }
    }
    // normaliza e combina
    const lexMax = Math.max(1e-9, ...lex.values())
    const semVals = [...sem.values()]
    const semMin = semVals.length ? Math.min(...semVals) : 0
    const semMax = semVals.length ? Math.max(...semVals) : 1
    const score = new Map()
    for (const n of notes) {
      const l = (lex.get(n.path) || 0) / lexMax
      const s = sem.has(n.path) ? (sem.get(n.path) - semMin) / Math.max(1e-9, semMax - semMin) : 0
      const total = semanticUsed ? 0.45 * l + 0.55 * s * s : l
      if (l > 0) why(n.path, 'termos')
      if (semanticUsed && s > 0.6) why(n.path, 'significado')
      if (total > 0) score.set(n.path, total)
    }
    // grafo: vizinhos das 3 melhores notas (que não sejam MOCs) ganham um bônus, dividido pelo número de
    // ligações da nota de origem — um índice que liga tudo não deve empurrar o vault inteiro para cima
    const top = [...score.entries()]
      .filter(([p]) => this.byPath(p).type !== 'moc')
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
    const inScope = new Set(notes.map((n) => n.path))
    for (const [p, s] of top) {
      const nb = this.neighbors(this.byPath(p))
      for (const m of nb)
        if (inScope.has(m.path) && m.type !== 'moc') {
          score.set(m.path, (score.get(m.path) || 0) + (s * 0.3) / Math.sqrt(nb.length))
          why(m.path, `ligada a [[${this.byPath(p).slug}]]`)
        }
    }
    const results = [...score.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([p, s]) => ({ ...this.brief(this.byPath(p)), score: Math.round(s * 1000) / 1000, why: [...new Set(reasons.get(p) || [])] }))
    return { query, semantic: semanticUsed, semanticError: semantic && !semanticUsed ? embedderError || 'modelo indisponível' : null, scope: scope || { kind: 'vault' }, results }
  }

  /* ---------- leitura com divulgação progressiva ---------- */
  read(ref, mode = 'summary') {
    this.scan()
    const n = this.need(ref)
    const base = {
      ...this.brief(n),
      links: n.links.map((l) => `[[${this.byPath(l.path)?.slug}]]`),
      backlinks: n.backlinks.map((b) => `[[${this.byPath(b.path)?.slug}]]`),
      brokenLinks: n.broken,
      words: n.words,
    }
    if (mode === 'summary') return base
    if (mode === 'outline') return { ...base, headings: n.headings }
    return { ...base, frontmatter: n.fm, body: n.body }
  }

  /** Ponto de partida para a IA: regras, MOCs com resumos e números do vault. */
  context() {
    this.scan()
    const live = this.live()
    let rules = ''
    try {
      rules = fs.readFileSync(path.join(this.root, '.ai', 'rules.md'), 'utf8')
    } catch {}
    const count = (t) => live.filter((n) => n.type === t).length
    const owner = this.ownerInstructions()
    return {
      vault: this.name,
      root: this.root,
      ownerInstructions: owner || null,
      notesForAI: live.filter((n) => n.annotations.length).slice(0, 60).map((n) => ({ link: `[[${n.slug}]]`, title: n.title, notes: n.annotations.map((a) => (a.title ? a.title + ': ' : '') + a.text) })),
      rules,
      stats: { notes: live.length, atomic: count('atomic'), mocs: count('moc'), projects: count('project'), references: count('reference'), inbox: live.filter((n) => n.path.startsWith('00-Inbox/')).length },
      mocs: live.filter((n) => n.type === 'moc').map((n) => ({ ...this.brief(n), links: n.links.length })),
      projects: live.filter((n) => n.type === 'project' && n.status !== 'archived').map((n) => this.brief(n)),
      tags: Object.entries(live.reduce((acc, n) => (n.tags.forEach((t) => (acc[t] = (acc[t] || 0) + 1)), acc), {}))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 40)
        .map(([t, c]) => `${t} (${c})`),
    }
  }

  /* ---------- sugestões de ligação ---------- */
  async suggestLinks(ref, { limit = 8 } = {}) {
    this.scan()
    const n = this.need(ref)
    const linked = new Set([n.path, ...n.links.map((l) => l.path)])
    const out = new Map()
    const plain = stripAccents(n.own.toLowerCase())
    // menções sem link: o título (ou apelido) de outra nota aparece no texto
    for (const m of this.live()) {
      if (linked.has(m.path)) continue
      const names = [m.title, ...m.aliases].map((s) => stripAccents(s.toLowerCase())).filter((s) => s.length > 3)
      const hit = names.find((s) => new RegExp(`(^|[^a-z0-9])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(plain))
      if (hit) out.set(m.path, { ...this.brief(m), reason: `o texto menciona "${hit}" sem link`, score: 1 })
    }
    // vizinhos por significado
    const store = await this.ensureEmbeddings(this.live())
    if (store && store.items[n.path]) {
      const v = store.items[n.path].v
      const sims = this.live()
        .filter((m) => !linked.has(m.path) && store.items[m.path])
        .map((m) => [m, cosine(v, store.items[m.path].v)])
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
      for (const [m, s] of sims) if (s > 0.82 && !out.has(m.path)) out.set(m.path, { ...this.brief(m), reason: `assunto parecido (similaridade ${s.toFixed(2)})`, score: s })
    }
    return [...out.values()].sort((a, b) => b.score - a.score).slice(0, limit)
  }

  /* ---------- saúde do vault ---------- */
  async health() {
    this.scan()
    const live = this.live()
    const issues = { frontmatter: [], brokenLinks: [], orphans: [], notInAnyMoc: [], duplicates: [], similar: [], stale: [], staleInbox: [] }
    for (const n of live) {
      const missing = []
      if (!n.hasFrontmatter) missing.push('sem frontmatter')
      if (n.fmError) missing.push(n.fmError)
      for (const k of ['id', 'title', 'type', 'status', 'created', 'updated']) if (n.hasFrontmatter && n.fm[k] == null) missing.push(`falta "${k}"`)
      if (n.hasFrontmatter && n.fm.type && !TYPES.includes(n.fm.type)) missing.push(`type inválido "${n.fm.type}"`)
      if (n.hasFrontmatter && n.fm.status && !STATUSES.includes(n.fm.status)) missing.push(`status inválido "${n.fm.status}"`)
      if (n.type !== 'inbox' && !n.summary) missing.push('sem summary')
      if (missing.length) issues.frontmatter.push({ link: `[[${n.slug}]]`, path: n.path, problems: missing })
      if (n.broken.length) issues.brokenLinks.push({ link: `[[${n.slug}]]`, path: n.path, targets: n.broken })
    }
    const structural = (n) => n.type === 'moc' || n.path.startsWith('00-Inbox/')
    // o home.md lista as notas recentes automaticamente: isso não conta como ligação de verdade
    const isHome = (p) => this.byPath(p)?.slug === 'home' && this.byPath(p)?.type === 'moc'
    for (const n of live) if (!structural(n) && !n.links.length && !n.backlinks.some((b) => !isHome(b.path))) issues.orphans.push({ link: `[[${n.slug}]]`, path: n.path, summary: n.summary })
    const fromMoc = new Set(live.filter((n) => n.type === 'moc' && n.slug !== 'home').flatMap((m) => m.links.map((l) => l.path)))
    for (const n of live) if (['atomic', 'reference'].includes(n.type) && n.status !== 'archived' && !fromMoc.has(n.path)) issues.notInAnyMoc.push({ link: `[[${n.slug}]]`, path: n.path, tags: n.tags })
    // títulos iguais
    const byTitle = new Map()
    // (conversas importadas repetem títulos como "Nova conversa": não contam como duplicata)
    for (const n of live) {
      if (n.fm.source_id != null && n.path.startsWith('00-Inbox/')) continue
      const k = slugify(n.title)
      byTitle.set(k, [...(byTitle.get(k) || []), n])
    }
    for (const group of byTitle.values()) if (group.length > 1) issues.duplicates.push({ title: group[0].title, notes: group.map((n) => `[[${n.slug}]]`) })
    // conteúdo muito parecido: possíveis duplicatas ou versões que podem se contradizer (a IA deve ler e comparar)
    const store = await this.ensureEmbeddings(live)
    const cand = live.filter((n) => !structural(n) && n.status !== 'archived')
    for (let i = 0; i < cand.length; i++)
      for (let j = i + 1; j < cand.length; j++) {
        const a = cand[i], b = cand[j]
        let sim
        if (store && store.items[a.path] && store.items[b.path]) sim = cosine(store.items[a.path].v, store.items[b.path].v)
        else {
          const ta = new Set(tokenize(a.title + ' ' + a.summary)), tb = new Set(tokenize(b.title + ' ' + b.summary))
          const inter = [...ta].filter((t) => tb.has(t)).length
          sim = inter / Math.max(1, new Set([...ta, ...tb]).size)
        }
        const threshold = store ? 0.93 : 0.7
        if (sim >= threshold && slugify(a.title) !== slugify(b.title))
          issues.similar.push({ notes: [`[[${a.slug}]]`, `[[${b.slug}]]`], similarity: Math.round(sim * 100) / 100, updated: [a.updated, b.updated], hint: 'Conteúdo muito parecido: verifique se é duplicata ou se uma contradiz/atualiza a outra.' })
      }
    const now = Date.now()
    const ageDays = (d) => (d ? Math.floor((now - new Date(d + 'T12:00:00').getTime()) / 86400000) : null)
    for (const n of live) {
      const age = ageDays(n.updated)
      if (n.type === 'project' && n.status !== 'archived' && age != null && age > 30) issues.stale.push({ link: `[[${n.slug}]]`, updated: n.updated, days: age, hint: 'Projeto sem atualização há mais de 30 dias.' })
      if (n.type === 'reference' && n.status === 'draft' && age != null && age > 90) issues.stale.push({ link: `[[${n.slug}]]`, updated: n.updated, days: age, hint: 'Referência em rascunho há mais de 90 dias.' })
      if (n.path.startsWith('00-Inbox/')) {
        const d = Math.floor((now - n.mtimeMs) / 86400000)
        if (d > 7) issues.staleInbox.push({ link: `[[${n.slug}]]`, days: d })
      }
    }
    const total = Object.values(issues).reduce((s, l) => s + l.length, 0)
    return { vault: this.name, notes: live.length, semantic: !!store, totalIssues: total, issues }
  }

  changelog(limit = 30) {
    try {
      const lines = fs.readFileSync(path.join(this.root, '.ai', 'changelog.md'), 'utf8').split('\n').filter((l) => l.startsWith('- '))
      return lines.slice(-limit).reverse()
    } catch {
      return []
    }
  }

  /** Árvore de pastas e arquivos (para a interface). */
  tree() {
    this.scan()
    const root = { name: this.name, path: '', dirs: {}, files: [] }
    const dirs = []
    const walk = (dir, rel) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) {
          const r = rel ? rel + '/' + e.name : e.name
          dirs.push(r)
          walk(path.join(dir, e.name), r)
        }
      }
    }
    if (this.exists()) walk(this.root, '')
    return { dirs: dirs.sort(), files: this.notes.map((n) => ({ ...this.brief(n), folder: n.folder, slug: n.slug, broken: n.broken.length, backlinks: n.backlinks.length, isTemplate: n.isTemplate, isProcessed: n.isProcessed })) }
  }
}

// Toda operação que grava passa pela trava entre processos.
for (const m of ['writeNote', 'link', 'move', 'processInbox', 'dismissInbox', 'importConversations', 'updateMocs', 'writeIndex']) {
  const orig = Vault.prototype[m]
  Vault.prototype[m] = function (...args) {
    return this.withLock(() => orig.apply(this, args))
  }
}

/* ============================================================
   Registro de vaults (vários vaults isolados)
   ============================================================ */
class VaultRegistry {
  constructor(configPath, { modelCache, defaultRoot } = {}) {
    this.configPath = configPath
    this.modelCache = modelCache
    this.defaultRoot = defaultRoot
    this.open = new Map()
  }
  load() {
    try {
      const c = JSON.parse(fs.readFileSync(this.configPath, 'utf8'))
      return { ...c, vaults: Array.isArray(c.vaults) ? c.vaults : [], active: c.active || null }
    } catch {
      return { vaults: [], active: null }
    }
  }
  /** Grava a lista de vaults de forma atômica (arquivo temporário + troca). */
  save(c) {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true })
    const tmp = this.configPath + '.tmp-' + process.pid
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + '\n')
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, this.configPath)
        return
      } catch (e) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i >= 40) {
          try {
            fs.unlinkSync(tmp)
          } catch {}
          throw e
        }
        sleep(15 + i * 10)
      }
    }
  }
  /**
   * Altera a lista de vaults com trava entre processos: vários agentes (cada um com seu servidor MCP) e o app
   * podem criar ou cadastrar vaults ao mesmo tempo sem que um apague o que o outro acabou de gravar.
   */
  mutate(fn) {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true })
    const lock = this.configPath + '.lock'
    const t0 = Date.now()
    for (let i = 0; ; i++) {
      try {
        fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
        break
      } catch (e) {
        if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EBUSY') throw e
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 10000) fs.unlinkSync(lock)
        } catch {}
        if (Date.now() - t0 > 20000) throw new Error('A lista de vaults está ocupada por outra alteração. Tente de novo.')
        sleep(10 + Math.min(80, i * 5))
      }
    }
    try {
      const c = this.load()
      const r = fn(c)
      this.save(c)
      return r
    } finally {
      try {
        fs.unlinkSync(lock)
      } catch {}
    }
  }
  list() {
    const c = this.load()
    return { active: c.active, vaults: c.vaults.map((v) => ({ ...v, exists: fs.existsSync(v.path) })) }
  }
  get(name) {
    const c = this.load()
    const n = name || c.active || c.vaults[0]?.name
    const v = c.vaults.find((x) => x.name.toLowerCase() === String(n || '').toLowerCase())
    if (!v) throw new Error(n ? `Vault "${n}" não existe. Vaults: ${c.vaults.map((x) => x.name).join(', ') || 'nenhum'}.` : 'Nenhum vault cadastrado ainda.')
    if (!this.open.has(v.path)) {
      const vault = new Vault(v.path, { name: v.name, modelCache: this.modelCache })
      try {
        vault.ensureAgentsFile() // vaults criados antes desta versão ganham o AGENTS.md
      } catch {}
      this.open.set(v.path, vault)
    }
    return this.open.get(v.path)
  }
  create(name, parent) {
    name = String(name || '').trim()
    if (!name) throw new Error('Dê um nome ao vault.')
    this.mutate((c) => {
      if (c.vaults.some((v) => v.name.toLowerCase() === name.toLowerCase())) throw new Error(`Já existe um vault chamado "${name}".`)
      const root = path.join(parent || this.defaultRoot, name.replace(/[\\/:*?"<>|]/g, '_'))
      new Vault(root, { name, modelCache: this.modelCache }).scaffold()
      c.vaults.push({ name, path: root })
      if (!c.active) c.active = name
    })
    return this.get(name)
  }
  /** Cadastra uma pasta que já existe (ex.: um vault do Obsidian). A estrutura padrão é criada sem mexer no que existe. */
  attach(root, name) {
    root = path.resolve(root)
    if (!fs.existsSync(root)) throw new Error('Pasta não encontrada: ' + root)
    name = String(name || path.basename(root)).trim()
    name = this.mutate((c) => {
      if (c.vaults.some((v) => path.resolve(v.path) === root)) throw new Error('Essa pasta já é um vault cadastrado.')
      if (c.vaults.some((v) => v.name.toLowerCase() === name.toLowerCase())) name = `${name} (${c.vaults.length + 1})`
      new Vault(root, { name, modelCache: this.modelCache }).scaffold()
      c.vaults.push({ name, path: root })
      if (!c.active) c.active = name
      return name
    })
    return this.get(name)
  }
  /** Tira do cadastro (os arquivos continuam no disco). */
  detach(name) {
    this.mutate((c) => {
      c.vaults = c.vaults.filter((v) => v.name !== name)
      if (c.active === name) c.active = c.vaults[0]?.name || null
    })
  }
  setActive(name) {
    const v = this.get(name)
    this.mutate((c) => {
      c.active = v.name
    })
    return v
  }
}

const AGENT_FILES = new Set(['agents.md', 'claude.md', 'gemini.md'])
const OWNER_BEGIN = '<!-- dono:begin -->'
const OWNER_END = '<!-- dono:end -->'
const OWNER_PLACEHOLDER = '<!-- Escreva aqui o que a IA deve saber ou seguir neste vault: como organizar, o que evitar, quais assuntos importam, quais tags são a mesma coisa… O app nunca mexe nesta seção. -->'
const agentsMd = (name, mine) => `# Instruções para agentes de IA — vault "${name}"

Este arquivo é lido por agentes que abrem a pasta direto (Codex, Claude Code, Gemini CLI, OpenBot…).
Agentes conectados pelo servidor MCP do Notepad Everywhere recebem o mesmo conteúdo em \`vault_context\`.

## Instruções do dono do vault (têm prioridade sobre as regras abaixo)

${OWNER_BEGIN}
${mine}
${OWNER_END}

## Notas para a IA dentro das notas

O dono também deixa observações dentro das próprias notas, num bloco assim:

\`\`\`md
> [!nota-para-ia] 2026-11-28
> Esta nota está desatualizada; a versão nova é a outra-nota.
\`\`\`

Leia e siga esses blocos. Não crie, não altere e não apague blocos \`[!nota-para-ia]\`: eles são do dono.

## Regras do vault

${RULES_MD.replace(/^# .*\n+/, '')}`

/* ============================================================
   Textos padrão
   ============================================================ */
const RULES_MD = `# Regras deste vault para IAs

Este vault é um "segundo cérebro" em Markdown no formato do Obsidian. Siga estas regras ao ler e escrever.

## Como ler (economize contexto)
1. Comece pelo MOC [[home]] e pelos MOCs de \`01-MOCs/\`; eles dizem onde cada assunto está.
2. Decida pelo campo \`summary\` do frontmatter (ou pela busca) quais notas abrir. Só leia a nota inteira quando o resumo não bastar.
3. Siga \`[[links]]\` e backlinks no máximo 2 níveis.

## Como escrever
- Toda nota tem o frontmatter completo: id, title, type, status, tags, summary, created, updated.
- \`summary\`: 1–2 frases densas, que deixem claro do que a nota trata e o que ela conclui.
- Notas atômicas (\`02-Notas/\`): uma ideia por nota. Se o texto tiver duas ideias, faça duas notas e ligue as duas.
- Ligue cada nota nova a pelo menos uma existente com \`[[link]]\` e garanta que ela apareça em algum MOC (pelas tags que o MOC cobre).
- Nunca apague notas: use \`status: archived\`.
- Ao processar \`00-Inbox/\`, o original vai para \`00-Inbox/_processados/\`.
- Registre o motivo de cada alteração (o sistema grava em \`.ai/changelog.md\`).

## Como responder
- Cite as notas usadas com \`[[wikilinks]]\`.
- Se duas notas se contradizem, diga quais são e qual é a mais recente (\`updated\`).
`

const fmBlock = (type, extra = '') => `---\nid: "{{id}}"\ntitle: "{{title}}"\ntype: ${type}\nstatus: draft\ntags: []\nsummary: ""\ncreated: "{{date}}"\nupdated: "{{date}}"\n${extra}---\n\n`
const TEMPLATE_BODIES = {
  atomic: '# {{title}}\n\n## Ideia\n\n\n## Por que importa\n\n\n## Relacionadas\n\n',
  moc: '# {{title}}\n\n## Visão geral\n\n',
  project: '# {{title}}\n\n## Objetivo\n\n\n## Contexto\n\n\n## Decisões\n\n\n## Próximos passos\n\n- [ ] \n\n## Histórico\n\n\n## Relacionadas\n\n',
  reference: '# {{title}}\n\n## Fonte\n\n\n## Resumo\n\n\n## Pontos-chave\n\n\n## Citações\n\n\n## Relacionadas\n\n',
  inbox: '',
}
const TEMPLATES = {
  atomic: fmBlock('atomic') + TEMPLATE_BODIES.atomic,
  moc: fmBlock('moc', 'covers: []\n') + TEMPLATE_BODIES.moc + `${AUTO_BEGIN}\n${AUTO_END}\n`,
  project: fmBlock('project') + TEMPLATE_BODIES.project,
  reference: fmBlock('reference', 'source: ""\n') + TEMPLATE_BODIES.reference,
  inbox: fmBlock('inbox') + '\n',
}

module.exports = { Vault, VaultRegistry, parseNote, serializeNote, extractLinks, findAnnotations, annotationBlock, slugify, tokenize, TYPES, STATUSES, FOLDER_OF, FOLDERS, EMBED_MODEL, today }
