import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { marked } from 'marked'
import {
  ArchiveRestore,
  ArrowLeft,
  Bot,
  BookOpenText,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Columns2,
  DatabaseBackup,
  FilePlus2,
  FileText,
  FolderOpen,
  FolderPlus,
  HeartPulse,
  History,
  Inbox,
  Link2,
  ListChecks,
  Loader2,
  MessagesSquare,
  Network,
  PencilLine,
  Plus,
  RefreshCw,
  Search,
  ScrollText,
  Sparkles,
  StickyNote,
  Unplug,
  X,
} from 'lucide-react'
import { useStore } from '../store'
import { nativeVault, vcall, TYPE_COLOR, TYPE_LABEL, type LinkRef, type NoteBrief, type Scope, type SearchResult, type TreeFile, type VaultInfo } from './api'

/* ============================================================
   Markdown → HTML (com [[wikilinks]] clicáveis e sem scripts)
   ============================================================ */
function renderMarkdown(md: string, exists: (target: string) => boolean): string {
  const body = md.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/, '')
  // troca [[alvo|apelido]] por link, fora de blocos de código
  const parts = body.split(/(```[\s\S]*?```|`[^`\n]*`)/g)
  const linked = parts
    .map((p, i) =>
      i % 2
        ? p
        : p.replace(/!?\[\[([^\[\]|#\n]+)(#[^\[\]|\n]*)?(\|[^\[\]\n]*)?\]\]/g, (_m, t: string, _h, a?: string) => {
            const target = t.trim()
            const label = (a ? a.slice(1) : target).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!)
            return `<a class="wl${exists(target) ? '' : ' wl-broken'}" data-wl="${encodeURIComponent(target)}">${label}</a>`
          }),
    )
    .join('')
  const html = marked.parse(linked, { async: false, gfm: true }) as string
  // remove o que poderia executar código (notas podem ter vindo de agentes ou da web)
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html')
  doc.querySelectorAll('script,style,iframe,object,embed,form').forEach((n) => n.remove())
  // > [!nota-para-ia] … vira um quadro destacado (como no Obsidian)
  doc.querySelectorAll('blockquote').forEach((bq) => {
    const p = bq.querySelector('p')
    if (!p || !/^\s*\[!nota-para-ia\]/i.test(p.innerHTML)) return
    bq.classList.add('callout-ia')
    p.innerHTML = p.innerHTML.replace(/^\s*\[!nota-para-ia\][+-]?[ \t]*([^\n<]*)\n?/i, (_m, t: string) => `<span class="callout-ia-title">Nota para a IA${t.trim() ? ' · ' + t.trim() : ''}</span>`)
  })
  doc.querySelectorAll('*').forEach((el) => {
    for (const at of Array.from(el.attributes)) if (at.name.startsWith('on') || (/^(href|src)$/.test(at.name) && /^\s*javascript:/i.test(at.value))) el.removeAttribute(at.name)
    if (el.tagName === 'A' && el.getAttribute('href')) el.setAttribute('target', '_blank')
  })
  return doc.body.firstElementChild!.innerHTML
}

const parseFm = (raw: string): Record<string, string> => {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
  const out: Record<string, string> = {}
  if (!m) return out
  let key = ''
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (kv) {
      key = kv[1]
      out[key] = kv[2].replace(/^["']|["']$/g, '')
    } else if (key && /^\s+-\s+/.test(line)) out[key] = (out[key] ? out[key] + ', ' : '') + line.replace(/^\s+-\s+/, '').replace(/^["']|["']$/g, '')
  }
  if (out.tags) out.tags = out.tags.replace(/^\[|\]$/g, '')
  return out
}

/* ============================================================
   Peças pequenas
   ============================================================ */
function Modal({ title, icon, onClose, children, width = 640 }: { title: string; icon: React.ReactNode; onClose: () => void; children: React.ReactNode; width?: number }) {
  return (
    <div className="fixed inset-0 z-[90] bg-black/50 flex items-start justify-center pt-[7vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="pop max-w-[94vw] max-h-[86vh] overflow-auto p-4 flex flex-col gap-3" style={{ width }} role="dialog" aria-label={title}>
        <div className="flex items-center gap-2">
          <span className="text-accent">{icon}</span>
          <div className="font-semibold text-[15px]">{title}</div>
          <button className="icon-btn ml-auto" title="Fechar" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}
const TypeDot = ({ type }: { type: NoteBrief['type'] }) => <span className="w-2 h-2 rounded-full shrink-0" style={{ background: TYPE_COLOR[type] }} title={TYPE_LABEL[type]} />

/* ============================================================
   Grafo do vault
   ============================================================ */
interface GNode {
  path: string
  slug: string
  title: string
  type: NoteBrief['type']
  tags: string[]
  degree: number
  summary: string
  x: number
  y: number
  vx: number
  vy: number
}
function VaultGraph({ vault, current, onOpen }: { vault: string; current: string | null; onOpen: (p: string) => void }) {
  const [data, setData] = useState<{ nodes: GNode[]; edges: { from: string; to: string }[] } | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const [, tick] = useState(0)
  const [view, setView] = useState({ x: 0, y: 0, k: 1 })
  const drag = useRef<{ id: string | null; px: number; py: number; moved: boolean } | null>(null)
  const svg = useRef<SVGSVGElement>(null)
  useEffect(() => {
    vcall('graph', vault).then((g: any) => {
      const nodes: GNode[] = g.nodes.map((n: any, i: number) => {
        const a = (i / Math.max(1, g.nodes.length)) * Math.PI * 2
        return { ...n, x: Math.cos(a) * 220, y: Math.sin(a) * 180, vx: 0, vy: 0 }
      })
      setData({ nodes, edges: g.edges })
    })
  }, [vault])
  useEffect(() => {
    if (!data) return
    let alpha = 1
    let raf = 0
    const by = new Map(data.nodes.map((n) => [n.path, n]))
    const step = () => {
      if (alpha > 0.02) {
        const ns = data.nodes
        for (let i = 0; i < ns.length; i++)
          for (let j = i + 1; j < ns.length; j++) {
            const p = ns[i], q = ns[j]
            let dx = p.x - q.x, dy = p.y - q.y
            const d2 = dx * dx + dy * dy + 0.01, d = Math.sqrt(d2), f = (9000 / d2) * alpha
            dx /= d
            dy /= d
            p.vx += dx * f
            p.vy += dy * f
            q.vx -= dx * f
            q.vy -= dy * f
          }
        for (const e of data.edges) {
          const p = by.get(e.from), q = by.get(e.to)
          if (!p || !q) continue
          const dx = q.x - p.x, dy = q.y - p.y, d = Math.sqrt(dx * dx + dy * dy) + 0.01, f = ((d - 160) / d) * 0.04 * alpha
          p.vx += dx * f
          p.vy += dy * f
          q.vx -= dx * f
          q.vy -= dy * f
        }
        for (const n of ns) {
          n.vx -= n.x * 0.006 * alpha
          n.vy -= n.y * 0.008 * alpha
          if (drag.current?.id !== n.path) {
            n.x += Math.max(-25, Math.min(25, n.vx))
            n.y += Math.max(-25, Math.min(25, n.vy))
          }
          n.vx *= 0.8
          n.vy *= 0.8
        }
        alpha *= 0.99
        tick((t) => t + 1)
      }
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [data])
  if (!data) return <div className="flex-1 flex items-center justify-center text-muted"><Loader2 className="animate-spin" size={18} /></div>
  const by = new Map(data.nodes.map((n) => [n.path, n]))
  const near = hover ? new Set([hover, ...data.edges.flatMap((e) => (e.from === hover ? [e.to] : e.to === hover ? [e.from] : []))]) : null
  const world = (cx: number, cy: number) => {
    const r = svg.current!.getBoundingClientRect()
    return { x: (cx - r.left - r.width / 2 - view.x) / view.k, y: (cy - r.top - r.height / 2 - view.y) / view.k }
  }
  return (
    <div className="flex-1 relative overflow-hidden bg-bg">
      <div className="absolute top-2 left-3 z-10 text-xs text-muted flex gap-3 flex-wrap pointer-events-none">
        {Object.entries(TYPE_LABEL).map(([t, l]) => (
          <span key={t} className="flex items-center gap-1">
            <span className="w-2.5 h-2.5 rounded-full" style={{ background: TYPE_COLOR[t as NoteBrief['type']] }} /> {l}
          </span>
        ))}
      </div>
      <div className="absolute top-2 right-3 z-10 flex gap-1">
        <button className="btn" title="Diminuir zoom" onClick={() => setView((v) => ({ ...v, k: Math.max(0.3, v.k / 1.25) }))}>−</button>
        <button className="btn" title="Aumentar zoom" onClick={() => setView((v) => ({ ...v, k: Math.min(3, v.k * 1.25) }))}>+</button>
        <button className="btn" title="Centralizar" onClick={() => setView({ x: 0, y: 0, k: 1 })}>Centralizar</button>
      </div>
      <svg
        ref={svg}
        className="w-full h-full cursor-grab"
        data-vault-graph
        onWheel={(e) => setView((v) => ({ ...v, k: Math.max(0.3, Math.min(3, v.k * (e.deltaY < 0 ? 1.1 : 0.9))) }))}
        onPointerDown={(e) => {
          if (e.target === svg.current) {
            drag.current = { id: null, px: e.clientX, py: e.clientY, moved: false }
            svg.current!.setPointerCapture(e.pointerId)
          }
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d) return
          if (Math.abs(e.clientX - d.px) + Math.abs(e.clientY - d.py) > 3) d.moved = true
          if (d.id) {
            const n = by.get(d.id)!
            const w = world(e.clientX, e.clientY)
            n.x = w.x
            n.y = w.y
            tick((t) => t + 1)
          } else {
            setView((v) => ({ ...v, x: v.x + e.clientX - d.px, y: v.y + e.clientY - d.py }))
            d.px = e.clientX
            d.py = e.clientY
          }
        }}
        onPointerUp={() => {
          const d = drag.current
          if (d?.id && !d.moved) onOpen(d.id)
          drag.current = null
        }}
      >
        <g style={{ transform: `translate(calc(50% + ${view.x}px), calc(50% + ${view.y}px)) scale(${view.k})` }}>
          {data.edges.map((e, i) => {
            const p = by.get(e.from), q = by.get(e.to)
            if (!p || !q) return null
            const hot = near && (e.from === hover || e.to === hover)
            return <line key={i} x1={p.x} y1={p.y} x2={q.x} y2={q.y} stroke={hot ? 'var(--accent)' : 'var(--muted)'} strokeOpacity={near ? (hot ? 0.9 : 0.08) : 0.35} />
          })}
          {data.nodes.map((n) => {
            const r = (n.type === 'moc' ? 10 : 6) + Math.min(9, n.degree)
            return (
              <g
                key={n.path}
                data-graph-node={n.path}
                transform={`translate(${n.x},${n.y})`}
                opacity={near && !near.has(n.path) ? 0.15 : 1}
                className="cursor-pointer"
                onPointerEnter={() => setHover(n.path)}
                onPointerLeave={() => setHover(null)}
                onPointerDown={(e) => {
                  drag.current = { id: n.path, px: e.clientX, py: e.clientY, moved: false }
                  svg.current!.setPointerCapture(e.pointerId)
                }}
              >
                <title>{`${n.title}\n${n.summary}`}</title>
                <circle r={r} fill={TYPE_COLOR[n.type]} stroke={n.path === current ? 'var(--fg)' : 'var(--bg)'} strokeWidth={n.path === current ? 3 : 1.5} />
                <text y={r + 12} textAnchor="middle" fontSize={11} fill="var(--fg)" style={{ pointerEvents: 'none' }}>
                  {n.title}
                </text>
              </g>
            )
          })}
        </g>
      </svg>
    </div>
  )
}

/* ============================================================
   Tela principal
   ============================================================ */
export function VaultsView() {
  const [list, setList] = useState<{ active: string | null; vaults: VaultInfo[] } | null>(null)
  const [vault, setVault] = useState<string | null>(null)
  const [files, setFiles] = useState<TreeFile[]>([])
  const [dirs, setDirs] = useState<string[]>([])
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ '99-Templates': true, '00-Inbox/_processados': true })
  const [current, setCurrent] = useState<string | null>(null)
  const [raw, setRaw] = useState('')
  const [info, setInfo] = useState<{ backlinks: LinkRef[]; outgoing: LinkRef[]; broken: string[] } | null>(null)
  const [mode, setMode] = useState<'edit' | 'read' | 'split'>('split')
  const [center, setCenter] = useState<'note' | 'graph'>('note')
  const [right, setRight] = useState<'links' | 'notes' | 'suggest' | 'ai'>('links')
  const [saved, setSaved] = useState<'ok' | 'saving' | 'dirty'>('ok')
  const [q, setQ] = useState('')
  const [results, setResults] = useState<{ semantic: boolean; semanticError: string | null; results: SearchResult[] } | null>(null)
  const [searching, setSearching] = useState(false)
  const [modal, setModal] = useState<null | 'newVault' | 'newNote' | 'capture' | 'health' | 'history' | 'connect' | 'importClaude' | 'instructions' | 'versions' | 'triage' | 'backup'>(null)
  const [err, setErr] = useState('')
  const [progress, setProgress] = useState<{ done: number; total: number; notes: number } | null>(null)
  useEffect(() => {
    if (!nativeVault?.onProgress) return
    return nativeVault.onProgress((d) => {
      if (d.vault !== vault) return
      setProgress(d.done >= d.total ? null : d)
    })
  }, [vault])
  const dirty = useRef(false)
  const saveTimer = useRef<any>(null)
  const base = useRef<string | null>(null) // versão do arquivo quando a edição começou
  const pending = useRef<{ vault: string; rel: string; text: string; base: string | null } | null>(null)
  const [conflict, setConflict] = useState<{ disk: string; hash: string } | null>(null)
  const rawRef = useRef(raw)
  rawRef.current = raw

  const fail = (e: any) => setErr(String(e?.message || e))
  const loadList = useCallback(async () => {
    const l = await vcall<{ active: string | null; vaults: VaultInfo[] }>('list')
    setList(l)
    setVault((v) => (v && l.vaults.some((x) => x.name === v) ? v : l.active || l.vaults[0]?.name || null))
  }, [])
  const loadTree = useCallback(async (v = vault) => {
    if (!v) return
    const t = await vcall<{ dirs: string[]; files: TreeFile[] }>('tree', v)
    setFiles(t.files)
    setDirs(t.dirs)
  }, [vault])
  // Só a navegação mais recente vale: uma recarga automática (arquivo mudou no disco) que termina depois de
  // você clicar em outra nota não pode reabrir a anterior por cima.
  const want = useRef<string | null>(null)
  const open = useCallback(
    async (rel: string, opts: { keepIfDirty?: boolean } = {}) => {
      if (!vault) return
      if (opts.keepIfDirty && (dirty.current || rel !== want.current)) return
      if (!opts.keepIfDirty) want.current = rel
      const r = await vcall('readRaw', vault, rel)
      if (want.current !== rel) return
      base.current = r.hash
      if (opts.keepIfDirty && r.raw === rawRef.current) {
        setInfo({ backlinks: r.backlinks, outgoing: r.outgoing, broken: r.broken })
        return
      }
      setConflict(null)
      setCurrent(rel)
      setRaw(r.raw)
      setInfo({ backlinks: r.backlinks, outgoing: r.outgoing, broken: r.broken })
      setSaved('ok')
      dirty.current = false
      setCenter('note')
    },
    [vault],
  )

  useEffect(() => {
    if (nativeVault) loadList().catch(fail)
  }, [loadList])
  useEffect(() => {
    if (!vault) return
    vcall('setActive', vault).catch(() => {})
    setCurrent(null)
    want.current = null
    setRaw('')
    setResults(null)
    loadTree(vault).catch(fail)
  }, [vault])
  // abre o MOC inicial quando o vault carrega
  useEffect(() => {
    if (!current && files.length) {
      const home = files.find((f) => f.slug === 'home') || files.find((f) => !f.isTemplate)
      if (home) open(home.path).catch(fail)
    }
  }, [files])
  // mudanças no disco (Obsidian, agente de IA, Git)
  useEffect(() => {
    if (!nativeVault) return
    return nativeVault.onChanged((d) => {
      if (d.vault !== vault) return
      loadTree().catch(() => {})
      if (current) open(current, { keepIfDirty: true }).catch(() => {})
    })
  }, [vault, current, loadTree, open])

  const save = useCallback(
    (text: string, force = false) => {
      if (!vault || !current) return
      const rel = current
      pending.current = null
      setSaved('saving')
      vcall('writeRaw', vault, rel, text, base.current, force)
        .then((res: any) => {
          if (res.conflict) {
            // o arquivo mudou no disco enquanto você editava: não sobrescreve sem perguntar
            setConflict({ disk: res.disk, hash: res.hash })
            setSaved('dirty')
            return
          }
          base.current = res.hash
          setConflict(null)
          if (want.current !== rel) return
          dirty.current = false
          setSaved('ok')
          return Promise.all([loadTree(), vcall('readRaw', vault, rel).then((r) => setInfo({ backlinks: r.backlinks, outgoing: r.outgoing, broken: r.broken }))])
        })
        .catch((e) => (setSaved('dirty'), fail(e)))
    },
    [vault, current, loadTree],
  )
  const onEdit = (text: string) => {
    setRaw(text)
    dirty.current = true
    setSaved('dirty')
    if (conflict) return // espera você decidir o conflito
    clearTimeout(saveTimer.current)
    pending.current = { vault: vault!, rel: current!, text, base: base.current }
    saveTimer.current = setTimeout(() => save(text), 900)
  }
  // trocar de nota (ou de vault, ou sair da tela) com edição ainda não gravada: grava na hora em vez de perder
  useEffect(
    () => () => {
      clearTimeout(saveTimer.current)
      const p = pending.current
      pending.current = null
      if (p) vcall('writeRaw', p.vault, p.rel, p.text, p.base).then((res: any) => res.conflict && setErr(`"${p.rel}" mudou no disco enquanto você editava; sua última edição não foi gravada para não apagar a outra versão.`)).catch(fail)
    },
    [current, vault],
  )

  const resolve = useMemo(() => {
    const m = new Map<string, TreeFile>()
    const key = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\.md$/, '').trim()
    for (const f of files) if (!f.isTemplate) for (const k of [f.path, f.slug, f.title]) if (!m.has(key(k))) m.set(key(k), f)
    return (t: string) => m.get(key(t)) || m.get(key(t.split('/').pop() || ''))
  }, [files])
  const html = useMemo(() => renderMarkdown(raw, (t) => !!resolve(t)), [raw, resolve])
  const fm = useMemo(() => parseFm(raw), [raw])

  const runSearch = async () => {
    if (!vault || !q.trim()) return setResults(null)
    setSearching(true)
    try {
      setResults(await vcall('search', vault, q, { limit: 12 }))
    } catch (e) {
      fail(e)
    }
    setSearching(false)
  }

  if (!nativeVault)
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-muted p-8 text-center">
        <Bot size={28} />
        Os Vaults de IA gravam arquivos .md no seu computador, então funcionam só no app instalado.
        <button className="btn" onClick={() => useStore.setState({ view: 'page' })}>
          <ArrowLeft size={13} /> Voltar às anotações
        </button>
      </div>
    )

  /* ---------- árvore ---------- */
  const byDir = new Map<string, TreeFile[]>()
  for (const f of files) byDir.set(f.folder, [...(byDir.get(f.folder) || []), f])
  const children = (dir: string) => dirs.filter((d) => (dir ? d.startsWith(dir + '/') && !d.slice(dir.length + 1).includes('/') : !d.includes('/')))
  const renderDir = (dir: string, depth: number): React.ReactNode => {
    const name = dir.split('/').pop() || ''
    const items = (byDir.get(dir) || []).sort((a, b) => a.title.localeCompare(b.title, 'pt'))
    const isCollapsed = collapsed[dir]
    const total = files.filter((f) => f.folder === dir || f.folder.startsWith(dir + '/')).length
    return (
      <div key={dir}>
        <button className="w-full flex items-center gap-1 h-7 rounded-md hover:bg-panel2 text-[13px] text-left" style={{ paddingLeft: 4 + depth * 12 }} onClick={() => setCollapsed((c) => ({ ...c, [dir]: !c[dir] }))} aria-expanded={!isCollapsed}>
          {isCollapsed ? <ChevronRight size={13} className="text-muted" /> : <ChevronDown size={13} className="text-muted" />}
          {dir === '00-Inbox' ? <Inbox size={13} className="text-muted" /> : <FolderOpen size={13} className="text-muted" />}
          <span className="truncate flex-1">{name}</span>
          <span className="text-[10.5px] text-muted pr-2">{total}</span>
        </button>
        {!isCollapsed && (
          <>
            {children(dir).map((d) => renderDir(d, depth + 1))}
            {items.map((f) => (
              <button
                key={f.path}
                data-vault-file={f.path}
                className={'w-full flex items-center gap-1.5 h-7 rounded-md text-[13px] text-left pr-2 ' + (current === f.path ? 'bg-panel2 text-fg' : 'text-fg/85 hover:bg-panel2/60')}
                style={{ paddingLeft: 22 + depth * 12 }}
                title={f.summary || f.path}
                onClick={() => open(f.path).catch(fail)}
              >
                <TypeDot type={f.type} />
                <span className="truncate flex-1">{f.title}</span>
                {f.broken > 0 && <span className="text-[10px] text-red-400" title={`${f.broken} link(s) quebrado(s)`}>!</span>}
              </button>
            ))}
          </>
        )}
      </div>
    )
  }

  const cur = files.find((f) => f.path === current)

  return (
    <div className="h-full flex flex-col min-w-0 flex-1">
      {/* ---------- barra superior ---------- */}
      <div className="@container flex items-center gap-1.5 px-3 min-h-11 py-1 border-b border-line bg-panel shrink-0" data-vault-toolbar>
        <button className="icon-btn" title="Voltar às anotações" onClick={() => useStore.setState({ view: 'page' })}>
          <ArrowLeft size={16} />
        </button>
        <Bot size={16} className="text-accent" />
        <span className="font-semibold mr-1 whitespace-nowrap hidden @[1000px]:inline">Vaults de IA</span>
        <select value={vault || ''} onChange={(e) => setVault(e.target.value)} title="Vault aberto" className="!py-0.5 text-[13px] max-w-[180px]">
          {!list?.vaults.length && <option value="">— nenhum vault —</option>}
          {list?.vaults.map((v) => (
            <option key={v.name} value={v.name}>
              {v.name}
              {v.exists ? '' : ' (pasta não encontrada)'}
            </option>
          ))}
        </select>
        <button className="icon-btn" title="Novo vault" onClick={() => setModal('newVault')}>
          <FolderPlus size={15} />
        </button>
        <button className="icon-btn" title="Abrir uma pasta existente como vault (ex.: um vault do Obsidian)" onClick={() => vcall('attachDialog').then((r) => r && (loadList(), setVault(r.name))).catch(fail)}>
          <FolderOpen size={15} />
        </button>
        <button className="icon-btn" title="Tirar este vault do app (os arquivos continuam no disco)" disabled={!vault} onClick={() => vault && confirm(`Tirar o vault "${vault}" do app? Os arquivos continuam na pasta.`) && vcall('detach', vault).then(loadList).catch(fail)}>
          <Unplug size={15} />
        </button>
        <span className="w-px h-5 bg-line mx-1" />
        <button className="btn" disabled={!vault} onClick={() => setModal('newNote')} title="Nova nota">
          <FilePlus2 size={13} /> <span className="hidden @[1180px]:inline">Nova nota</span>
        </button>
        <button className="btn" disabled={!vault} onClick={() => setModal('capture')} title="Captura rápida na 00-Inbox">
          <Inbox size={13} /> <span className="hidden @[1180px]:inline">Capturar</span>
        </button>
        <button className="btn" disabled={!vault} onClick={() => setModal('triage')} title="Triagem da Inbox: virar nota, descartar ou pular, um item por vez ou vários de uma vez">
          <ListChecks size={13} /> <span className="hidden @[1180px]:inline">Triagem</span>
        </button>
        <button className="btn" disabled={!vault} onClick={() => setModal('importClaude')} title="Importar conversas do Claude, Claude Code, ChatGPT ou Gemini para a 00-Inbox">
          <MessagesSquare size={13} /> <span className="hidden @[1180px]:inline">Importar conversas</span>
        </button>
        <div className="relative ml-1 flex-1 min-w-[140px] max-w-[360px]">
          <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted" />
          <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && runSearch()} placeholder="Busca híbrida (termos + significado + grafo)…" className="w-full !pl-7 text-[13px]" aria-label="Buscar no vault" />
        </div>
        <button className="icon-btn" title="Buscar" onClick={runSearch} disabled={!vault}>
          {searching ? <Loader2 size={15} className="animate-spin" /> : <Search size={15} />}
        </button>
        <span className="flex-1" />
        <button className={'icon-btn ' + (center === 'graph' ? 'on' : '')} title="Grafo do vault" disabled={!vault} onClick={() => setCenter(center === 'graph' ? 'note' : 'graph')}>
          <Network size={16} />
        </button>
        <button className="icon-btn" title="Saúde do vault (órfãs, links quebrados, duplicatas…)" disabled={!vault} onClick={() => setModal('health')}>
          <HeartPulse size={16} />
        </button>
        <button className="icon-btn" title="Instruções para a IA neste vault (AGENTS.md)" disabled={!vault} onClick={() => setModal('instructions')}>
          <ScrollText size={16} />
        </button>
        <button className="icon-btn" title="Histórico de alterações" disabled={!vault} onClick={() => setModal('history')}>
          <History size={16} />
        </button>
        <button className="icon-btn" title="Backup dos vaults (cópia na pasta de backup do app e restauração)" onClick={() => setModal('backup')}>
          <DatabaseBackup size={15} />
        </button>
        <button className="icon-btn" title="Atualizar MOCs e índice da IA" disabled={!vault} onClick={() => vcall('updateMocs', vault).then(() => loadTree()).catch(fail)}>
          <RefreshCw size={15} />
        </button>
        <button className="btn btn-accent" title="Conectar um agente de IA (Claude, OpenBot, Gemini, Codex, Hermes…) a estes vaults" onClick={() => setModal('connect')}>
          <Sparkles size={13} /> <span className="hidden @[900px]:inline">Conectar IA</span>
        </button>
      </div>
      {progress && (
        <div className="px-4 py-1.5 text-[12px] border-b border-line bg-panel flex items-center gap-3" role="status" data-embed-progress>
          <Loader2 size={13} className="animate-spin text-accent" />
          <span className="whitespace-nowrap">Indexando {progress.notes} nota(s) para a busca por significado…</span>
          <div className="flex-1 h-1.5 rounded bg-panel2 overflow-hidden max-w-[360px]">
            <div className="h-full bg-accent transition-all" style={{ width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%` }} />
          </div>
          <span className="text-muted">{Math.round((progress.done / Math.max(1, progress.total)) * 100)}%</span>
        </div>
      )}
      {err && (
        <div className="px-4 py-1.5 text-[12.5px] bg-red-500/10 border-b border-red-500/30 flex items-center gap-2">
          {err}
          <button className="icon-btn !w-6 !h-6 ml-auto" title="Fechar" onClick={() => setErr('')}>
            <X size={13} />
          </button>
        </div>
      )}

      {!list ? (
        <div className="flex-1 flex items-center justify-center text-muted"><Loader2 className="animate-spin" size={18} /></div>
      ) : !list.vaults.length ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 text-muted text-center p-8">
          <Bot size={30} className="text-accent" />
          <div className="text-fg font-semibold">Nenhum vault ainda</div>
          <div className="max-w-md text-[13px]">Um vault é uma pasta de notas em Markdown, no formato do Obsidian, organizada para humanos e IAs. Crie um por área da vida (Pessoal, Trabalho, Estudos…).</div>
          <div className="flex gap-2">
            <button className="btn btn-accent" onClick={() => setModal('newVault')}>
              <FolderPlus size={13} /> Criar vault
            </button>
            <button className="btn" onClick={() => vcall('attachDialog').then((r) => r && (loadList(), setVault(r.name))).catch(fail)}>
              <FolderOpen size={13} /> Abrir pasta existente
            </button>
          </div>
        </div>
      ) : (
        <div className="flex-1 flex min-h-0">
          {/* ---------- árvore / resultados ---------- */}
          <aside className="w-[220px] xl:w-[260px] shrink-0 border-r border-line bg-panel flex flex-col min-h-0">
            {results ? (
              <div className="flex-1 overflow-auto p-1.5" data-vault-results>
                <div className="flex items-center text-[10px] uppercase tracking-wider text-muted px-2 py-1">
                  {results.results.length} resultado(s){results.semantic ? ' · com significado' : ''}
                  <button className="ml-auto hover:text-fg normal-case tracking-normal" onClick={() => setResults(null)}>
                    fechar
                  </button>
                </div>
                {!results.semantic && results.semanticError && <div className="text-[11px] text-muted px-2 pb-1">Busca por significado indisponível ({results.semanticError}); usei só termos e grafo.</div>}
                {results.results.map((r) => (
                  <button key={r.path} className="w-full text-left px-2 py-1.5 rounded-md hover:bg-panel2" onClick={() => open(r.path).catch(fail)}>
                    <div className="text-[13px] flex items-center gap-1.5">
                      <TypeDot type={r.type} /> <span className="truncate">{r.title}</span>
                    </div>
                    <div className="text-[11.5px] text-muted line-clamp-2">{r.summary}</div>
                    <div className="text-[10.5px] text-muted">{r.why.join(' · ')}</div>
                  </button>
                ))}
              </div>
            ) : (
              <div className="flex-1 overflow-auto p-1.5" role="tree" aria-label="Arquivos do vault">
                {children('').map((d) => renderDir(d, 0))}
                {(byDir.get('') || []).map((f) => (
                  <button key={f.path} className={'w-full flex items-center gap-1.5 h-7 rounded-md text-[13px] text-left px-2 ' + (current === f.path ? 'bg-panel2' : 'hover:bg-panel2/60')} onClick={() => open(f.path).catch(fail)}>
                    <TypeDot type={f.type} /> <span className="truncate">{f.title}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="px-3 py-1.5 border-t border-line text-[11px] text-muted flex items-center gap-2">
              <span className="truncate flex-1">{files.filter((f) => !f.isTemplate && !f.isProcessed).length} notas</span>
              <button className="hover:text-fg" title="Abrir a pasta do vault no Explorador" onClick={() => vcall('reveal', vault)}>
                abrir pasta
              </button>
            </div>
          </aside>

          {/* ---------- centro ---------- */}
          <main className="flex-1 min-w-0 flex flex-col">
            {center === 'graph' && vault ? (
              <VaultGraph vault={vault} current={current} onOpen={(p) => open(p).catch(fail)} />
            ) : !current ? (
              <div className="flex-1 flex items-center justify-center text-muted">Escolha uma nota na árvore.</div>
            ) : (
              <>
                {/* em janelas estreitas o título e o caminho encolhem (com "…"); os botões nunca quebram linha */}
                <div className="@container flex items-center gap-2 px-4 h-10 border-b border-line bg-panel shrink-0 min-w-0" data-note-header>
                  {cur && <TypeDot type={cur.type} />}
                  <span className="font-semibold truncate min-w-[60px] shrink" title={fm.title || cur?.title}>
                    {fm.title || cur?.title}
                  </span>
                  <span className="text-xs text-muted truncate min-w-0 flex-1" title={current}>
                    {current}
                  </span>
                  <button className="btn !py-0.5 text-xs shrink-0 whitespace-nowrap" title="Versões anteriores desta nota (desfazer alterações suas ou de uma IA)" onClick={() => setModal('versions')}>
                    <History size={12} /> <span className="hidden @[520px]:inline">Versões</span>
                  </button>
                  <span className="text-[11px] text-muted w-16 text-right shrink-0 whitespace-nowrap" data-save-state={saved}>
                    {saved === 'saving' ? 'salvando…' : saved === 'dirty' ? 'editando…' : 'salvo'}
                  </span>
                  <div className="flex rounded-md border border-line overflow-hidden text-xs shrink-0">
                    {(
                      [
                        ['edit', 'Editar', PencilLine],
                        ['split', 'Lado a lado', Columns2],
                        ['read', 'Ler', BookOpenText],
                      ] as const
                    ).map(([m, l, I]) => (
                      <button key={m} title={l} className={'px-2 py-1 flex items-center gap-1 whitespace-nowrap ' + (mode === m ? 'bg-panel2 text-fg' : 'text-muted')} onClick={() => setMode(m)}>
                        <I size={12} /> <span className="hidden @[520px]:inline">{l}</span>
                      </button>
                    ))}
                  </div>
                </div>
                {conflict && (
                  <div className="px-4 py-2 text-[12.5px] bg-amber-500/10 border-b border-amber-500/40 flex items-center gap-2 flex-wrap" role="alert" data-conflict>
                    <span className="flex-1 min-w-[260px]">Esta nota foi alterada fora do app (por um agente de IA, pelo Obsidian ou pelo Git) enquanto você editava. Nada foi sobrescrito.</span>
                    <button
                      className="btn"
                      title="Descarta a sua edição e mostra a versão que está no disco (sua edição vai para a área de transferência)"
                      onClick={() => {
                        navigator.clipboard.writeText(raw).catch(() => {})
                        base.current = conflict.hash
                        setRaw(conflict.disk)
                        dirty.current = false
                        setSaved('ok')
                        setConflict(null)
                      }}
                    >
                      Usar a versão do disco
                    </button>
                    <button className="btn btn-accent" title="Grava a sua versão por cima da outra" onClick={() => save(raw, true)}>
                      Manter a minha
                    </button>
                  </div>
                )}
                <div className="flex-1 flex min-h-0">
                  {mode !== 'read' && <MdEditor key={current} value={raw} onChange={onEdit} files={files} />}
                  {mode !== 'edit' && (
                    <div className={'flex-1 overflow-auto px-6 py-4 ' + (mode === 'split' ? 'border-l border-line' : '')}>
                      {(fm.summary || fm.tags || fm.status) && (
                        <div className="rounded-lg border border-line bg-panel2/50 p-3 mb-4 text-[12.5px] flex flex-col gap-1">
                          <div className="flex gap-2 flex-wrap items-center">
                            {cur && <span className="px-1.5 rounded text-white text-[11px]" style={{ background: TYPE_COLOR[cur.type] }}>{TYPE_LABEL[cur.type]}</span>}
                            {fm.status && <span className="text-muted">status: {fm.status}</span>}
                            {fm.updated && <span className="text-muted">atualizada em {fm.updated}</span>}
                            {fm.tags && fm.tags.split(',').filter((t) => t.trim()).map((t) => <span key={t} className="text-accent">#{t.trim()}</span>)}
                          </div>
                          {fm.summary ? <div><b>Resumo:</b> {fm.summary}</div> : cur?.type !== 'inbox' && <div className="text-amber-500">Sem resumo — a IA depende dele para decidir o que ler.</div>}
                        </div>
                      )}
                      <div
                        className="vault-md"
                        dangerouslySetInnerHTML={{ __html: html }}
                        onClick={(e) => {
                          const a = (e.target as HTMLElement).closest('a.wl') as HTMLElement | null
                          if (!a) return
                          e.preventDefault()
                          const f = resolve(decodeURIComponent(a.dataset.wl || ''))
                          if (f) open(f.path).catch(fail)
                          else if (vault && confirm(`A nota "${decodeURIComponent(a.dataset.wl || '')}" não existe. Criar agora?`)) setModal('newNote'), (pendingTitle.current = decodeURIComponent(a.dataset.wl || ''))
                        }}
                      />
                    </div>
                  )}
                </div>
              </>
            )}
          </main>

          {/* ---------- painel direito ---------- */}
          <aside className="w-[250px] xl:w-[300px] shrink-0 border-l border-line bg-panel flex flex-col min-h-0">
            <div className="flex border-b border-line shrink-0">
              {(
                [
                  ['links', 'Links', Link2],
                  ['notes', 'Para a IA', StickyNote],
                  ['suggest', 'Sugestões', Sparkles],
                  ['ai', 'Contexto', Bot],
                ] as const
              ).map(([t, l, I]) => (
                <button key={t} title={l} className={'flex-1 h-10 flex items-center justify-center gap-1 text-[12.5px] whitespace-nowrap border-b-2 ' + (right === t ? 'border-accent text-fg' : 'border-transparent text-muted hover:text-fg')} onClick={() => setRight(t)}>
                  <I size={13} /> <span className={right === t ? '' : 'hidden xl:inline'}>{l}</span>
                </button>
              ))}
            </div>
            <div className="flex-1 overflow-auto p-3 text-[13px]">
              {right === 'links' && <LinksPanel info={info} onOpen={(p) => open(p).catch(fail)} />}
              {right === 'notes' && (current ? <AiNotesPanel raw={raw} onChange={(t) => (onEdit(t), clearTimeout(saveTimer.current), save(t))} onInstructions={() => setModal('instructions')} /> : <div className="text-xs text-muted">Abra uma nota para deixar observações para a IA.</div>)}
              {right === 'suggest' && vault && current && <SuggestPanel key={current} vault={vault} note={current} onOpen={(p) => open(p).catch(fail)} onLinked={() => open(current).catch(fail)} onError={fail} />}
              {right === 'ai' && vault && <ContextPanel vault={vault} note={current} folder={cur?.folder || ''} onError={fail} />}
            </div>
          </aside>
        </div>
      )}

      {modal === 'newVault' && (
        <NewVaultDialog
          onClose={() => setModal(null)}
          onCreated={(name) => {
            setModal(null)
            loadList().then(() => setVault(name))
          }}
        />
      )}
      {modal === 'newNote' && vault && (
        <NewNoteDialog
          vault={vault}
          initialTitle={pendingTitle.current}
          onClose={() => ((pendingTitle.current = ''), setModal(null))}
          onCreated={(p) => {
            pendingTitle.current = ''
            setModal(null)
            loadTree().then(() => open(p))
          }}
        />
      )}
      {modal === 'capture' && vault && <CaptureDialog vault={vault} onClose={() => setModal(null)} onDone={(p) => (setModal(null), loadTree().then(() => open(p)))} />}
      {modal === 'health' && vault && <HealthDialog vault={vault} onClose={() => setModal(null)} onOpen={(ref) => { const f = resolve(ref.replace(/^\[\[|\]\]$/g, '')); if (f) (setModal(null), open(f.path)) }} />}
      {modal === 'history' && vault && <HistoryDialog vault={vault} onClose={() => setModal(null)} />}
      {modal === 'connect' && <ConnectDialog onClose={() => setModal(null)} />}
      {modal === 'versions' && vault && current && (
        <VersionsDialog
          vault={vault}
          note={current}
          currentRaw={raw}
          dirty={saved !== 'ok'}
          onClose={() => setModal(null)}
          onRestored={() => {
            setModal(null)
            pending.current = null
            dirty.current = false
            open(current).catch(fail)
          }}
        />
      )}
      {modal === 'backup' && <VaultBackupDialog onClose={() => setModal(null)} onRestored={(n) => loadList().then(() => setVault(n))} />}
      {modal === 'triage' && vault && <TriageDialog vault={vault} onClose={() => (setModal(null), loadTree())} onOpen={(p) => (setModal(null), loadTree().then(() => open(p)))} />}
      {modal === 'instructions' && vault && <InstructionsDialog vault={vault} onClose={() => setModal(null)} />}
      {modal === 'importClaude' && vault && <ImportClaudeDialog vault={vault} onClose={() => setModal(null)} onImported={() => loadTree()} onOpen={(p) => (setModal(null), open(p))} />}
    </div>
  )
}
const pendingTitle = { current: '' }

/* ============================================================
   Editor de Markdown com autocomplete de [[links]]
   ============================================================ */
function MdEditor({ value, onChange, files }: { value: string; onChange: (s: string) => void; files: TreeFile[] }) {
  const ta = useRef<HTMLTextAreaElement>(null)
  const [ac, setAc] = useState<{ start: number; query: string; index: number } | null>(null)
  const matches = useMemo(() => {
    if (!ac) return []
    const k = ac.query.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    return files
      .filter((f) => !f.isTemplate && !f.isProcessed)
      .filter((f) => !k || (f.title + ' ' + f.slug).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().includes(k))
      .slice(0, 8)
  }, [ac, files])
  const detect = (el: HTMLTextAreaElement) => {
    const upto = el.value.slice(0, el.selectionStart)
    const m = /\[\[([^\[\]\n|#]*)$/.exec(upto)
    setAc(m ? { start: upto.length - m[1].length, query: m[1], index: 0 } : null)
  }
  const insert = (f: TreeFile) => {
    const el = ta.current!
    const before = el.value.slice(0, ac!.start)
    let after = el.value.slice(el.selectionStart)
    if (after.startsWith(']]')) after = after.slice(2)
    const text = before + f.slug + ']]' + after
    onChange(text)
    setAc(null)
    requestAnimationFrame(() => {
      el.focus()
      const pos = (before + f.slug + ']]').length
      el.setSelectionRange(pos, pos)
    })
  }
  return (
    <div className="flex-1 relative min-w-0 flex">
      <textarea
        ref={ta}
        value={value}
        spellCheck={false}
        aria-label="Editor de Markdown"
        data-vault-editor
        className="flex-1 !border-0 !rounded-none !bg-bg font-mono text-[13px] leading-relaxed !p-4 resize-none"
        style={{ tabSize: 4 }}
        onChange={(e) => {
          onChange(e.target.value)
          detect(e.target)
        }}
        onClick={(e) => detect(e.currentTarget)}
        onKeyDown={(e) => {
          if (ac && matches.length) {
            if (e.key === 'ArrowDown') return e.preventDefault(), setAc({ ...ac, index: (ac.index + 1) % matches.length })
            if (e.key === 'ArrowUp') return e.preventDefault(), setAc({ ...ac, index: (ac.index - 1 + matches.length) % matches.length })
            if (e.key === 'Enter' || e.key === 'Tab') return e.preventDefault(), insert(matches[ac.index])
            if (e.key === 'Escape') return e.preventDefault(), setAc(null)
          }
          if (e.key === 'Tab') {
            // Tab escreve um recuo (não pula para o próximo botão)
            e.preventDefault()
            const el = e.currentTarget
            const s = el.selectionStart
            onChange(el.value.slice(0, s) + '\t' + el.value.slice(el.selectionEnd))
            requestAnimationFrame(() => el.setSelectionRange(s + 1, s + 1))
          }
        }}
      />
      {ac && matches.length > 0 && (
        <div className="pop absolute left-4 bottom-4 z-20 w-80 p-1" role="listbox" aria-label="Notas para linkar">
          <div className="text-[10px] uppercase tracking-wider text-muted px-2 py-1">Linkar nota — ↑↓ escolhe, Enter insere</div>
          {matches.map((f, i) => (
            <button key={f.path} role="option" aria-selected={i === ac.index} className={'w-full text-left px-2 py-1 rounded-md flex items-center gap-1.5 text-[13px] ' + (i === ac.index ? 'bg-panel2' : '')} onMouseDown={(e) => (e.preventDefault(), insert(f))}>
              <TypeDot type={f.type} /> <span className="truncate">{f.title}</span>
              <span className="text-[11px] text-muted ml-auto">{f.slug}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/* ============================================================
   Painéis da direita
   ============================================================ */
function LinksPanel({ info, onOpen }: { info: { backlinks: LinkRef[]; outgoing: LinkRef[]; broken: string[] } | null; onOpen: (p: string) => void }) {
  if (!info) return <div className="text-muted text-xs">Abra uma nota.</div>
  const Item = ({ r }: { r: LinkRef }) => (
    <button className="w-full text-left rounded-lg border border-line bg-panel2/40 hover:border-accent px-2.5 py-2" onClick={() => onOpen(r.path)}>
      <div className="flex items-center gap-1.5 text-[13px]">
        <TypeDot type={r.type} /> <span className="truncate">{r.title}</span>
      </div>
      <div className="text-[11.5px] text-muted line-clamp-2 mt-0.5">…{r.context}…</div>
    </button>
  )
  return (
    <div className="flex flex-col gap-3" data-backlinks>
      <div>
        <div className="text-[10px] uppercase tracking-wider text-muted mb-1.5">Backlinks ({info.backlinks.length})</div>
        <div className="flex flex-col gap-1.5" data-backlinks-in>{info.backlinks.length ? info.backlinks.map((r) => <Item key={r.path} r={r} />) : <div className="text-xs text-muted">Nenhuma nota aponta para esta.</div>}</div>
      </div>
      <div>
        <div className="text-[10px] uppercase tracking-wider text-muted mb-1.5">Links desta nota ({info.outgoing.length})</div>
        <div className="flex flex-col gap-1.5">{info.outgoing.length ? info.outgoing.map((r) => <Item key={r.path} r={r} />) : <div className="text-xs text-muted">Nenhum link ainda. Digite [[ no editor.</div>}</div>
      </div>
      {info.broken.length > 0 && (
        <div>
          <div className="text-[10px] uppercase tracking-wider text-red-400 mb-1.5">Links quebrados ({info.broken.length})</div>
          {info.broken.map((b) => <div key={b} className="text-xs text-red-400">[[{b}]]</div>)}
        </div>
      )}
    </div>
  )
}

function SuggestPanel({ vault, note, onOpen, onLinked, onError }: { vault: string; note: string; onOpen: (p: string) => void; onLinked: () => void; onError: (e: any) => void }) {
  const [list, setList] = useState<(NoteBrief & { reason: string })[] | null>(null)
  const [done, setDone] = useState<Record<string, boolean>>({})
  useEffect(() => {
    vcall('suggest', vault, note).then(setList).catch(onError)
  }, [vault, note])
  if (!list) return <div className="flex items-center gap-2 text-muted text-xs"><Loader2 size={13} className="animate-spin" /> Procurando ligações (a 1ª vez baixa o modelo de busca por significado, ~130 MB)…</div>
  if (!list.length) return <div className="text-xs text-muted">Nenhuma sugestão: esta nota já está bem ligada.</div>
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-[11.5px] text-muted mb-1">Notas que mencionam o mesmo assunto mas ainda não estão ligadas a esta.</div>
      {list.map((s) => (
        <div key={s.path} className="rounded-lg border border-line bg-panel2/40 px-2.5 py-2">
          <button className="text-[13px] flex items-center gap-1.5 text-left hover:text-accent" onClick={() => onOpen(s.path)}>
            <TypeDot type={s.type} /> {s.title}
          </button>
          <div className="text-[11.5px] text-muted">{s.reason}</div>
          <button
            className="btn !py-0.5 mt-1.5"
            disabled={done[s.path]}
            onClick={() =>
              vcall('link', vault, note, s.path, s.reason)
                .then(() => (setDone((d) => ({ ...d, [s.path]: true })), onLinked()))
                .catch(onError)
            }
          >
            {done[s.path] ? <Check size={12} /> : <Link2 size={12} />} {done[s.path] ? 'Ligada' : 'Ligar'}
          </button>
        </div>
      ))}
    </div>
  )
}

function ContextPanel({ vault, note, folder, onError }: { vault: string; note: string | null; folder: string; onError: (e: any) => void }) {
  const [kind, setKind] = useState<Scope['kind']>(note ? 'note' : 'vault')
  const [q, setQ] = useState('')
  const [text, setText] = useState('')
  const [copied, setCopied] = useState(false)
  const scope: Scope = kind === 'note' && note ? { kind: 'note', note } : kind === 'folder' ? { kind: 'folder', folder } : { kind: 'vault' }
  const build = () => vcall<string>('contextPack', vault, scope, q.trim() || null).then((t) => (setText(t), setCopied(false))).catch(onError)
  return (
    <div className="flex flex-col gap-2">
      <div className="text-[11.5px] text-muted">Monta um pacote de contexto econômico (regras + resumos, e a nota inteira só quando ela é o foco) para colar em qualquer chat de IA. Com o Claude conectado (botão "Conectar IA"), ele busca sozinho.</div>
      <label className="text-xs text-muted flex flex-col gap-1">
        Escopo
        <select value={kind} onChange={(e) => setKind(e.target.value as Scope['kind'])}>
          <option value="vault">Vault inteiro</option>
          <option value="folder" disabled={!folder}>Pasta atual{folder ? ` (${folder})` : ''}</option>
          <option value="note" disabled={!note}>Nota aberta + notas ligadas</option>
        </select>
      </label>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Pergunta (opcional): filtra as notas mais relevantes" className="text-[13px]" />
      <button className="btn btn-accent" onClick={build}>
        <Bot size={13} /> Montar contexto
      </button>
      {text && (
        <>
          <textarea readOnly value={text} className="font-mono text-[11.5px] h-56" aria-label="Contexto montado" />
          <button className="btn" onClick={() => navigator.clipboard.writeText(text).then(() => setCopied(true))}>
            {copied ? <Check size={13} /> : <ClipboardCopy size={13} />} {copied ? 'Copiado' : 'Copiar'}
          </button>
          <div className="text-[11px] text-muted">~{Math.round(text.length / 4).toLocaleString('pt-BR')} tokens</div>
        </>
      )}
    </div>
  )
}

/* ============================================================
   Diálogos
   ============================================================ */
function NewVaultDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (name: string) => void }) {
  const [name, setName] = useState('')
  const [err, setErr] = useState('')
  const create = () =>
    vcall<{ name: string; path: string }>('create', name)
      .then((r) => onCreated(r.name))
      .catch((e) => setErr(e.message))
  return (
    <Modal title="Novo vault" icon={<FolderPlus size={18} />} onClose={onClose} width={480}>
      <div className="text-[12.5px] text-muted">Cria uma pasta em Documentos\Notepad Everywhere Vaults com a estrutura padrão: 00-Inbox, 01-MOCs, 02-Notas, 03-Projetos, 04-Referencias, 99-Templates e .ai. Ela abre também no Obsidian.</div>
      <div className="flex flex-wrap gap-1">
        {['Pessoal', 'Trabalho', 'Projetos', 'Estudos'].map((s) => (
          <button key={s} className="btn !py-0.5" onClick={() => setName(s)}>
            {s}
          </button>
        ))}
      </div>
      <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} placeholder="Nome do vault" />
      {err && <div className="text-[12.5px] text-red-400">{err}</div>}
      <div className="flex justify-end gap-2">
        <button className="btn" onClick={onClose}>Cancelar</button>
        <button className="btn btn-accent" disabled={!name.trim()} onClick={create}>
          <Plus size={13} /> Criar
        </button>
      </div>
    </Modal>
  )
}

function NewNoteDialog({ vault, initialTitle, onClose, onCreated }: { vault: string; initialTitle?: string; onClose: () => void; onCreated: (path: string) => void }) {
  const [title, setTitle] = useState(initialTitle || '')
  const [type, setType] = useState<NoteBrief['type']>('atomic')
  const [summary, setSummary] = useState('')
  const [tags, setTags] = useState('')
  const [covers, setCovers] = useState('')
  const [err, setErr] = useState('')
  const create = () =>
    vcall<{ path: string }>('createNote', vault, {
      title,
      type,
      summary,
      tags: tags.split(/[,\s]+/).filter(Boolean),
      covers: type === 'moc' ? covers.split(/[,\s]+/).filter(Boolean) : undefined,
    })
      .then((r) => onCreated(r.path))
      .catch((e) => setErr(e.message))
  return (
    <Modal title="Nova nota" icon={<FilePlus2 size={18} />} onClose={onClose} width={560}>
      <div className="grid grid-cols-5 gap-1">
        {(Object.keys(TYPE_LABEL) as NoteBrief['type'][]).map((t) => (
          <button key={t} className={'btn !justify-center !text-[11.5px] ' + (type === t ? 'btn-on' : '')} onClick={() => setType(t)}>
            <span className="w-2 h-2 rounded-full" style={{ background: TYPE_COLOR[t] }} /> {TYPE_LABEL[t].split(' ')[0]}
          </button>
        ))}
      </div>
      <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Título claro da nota" />
      <textarea value={summary} onChange={(e) => setSummary(e.target.value)} placeholder={type === 'inbox' ? 'Resumo (opcional na inbox)' : 'Resumo: 1–2 frases densas — do que trata e o que conclui. A IA usa isto para decidir se lê a nota.'} className="h-20" />
      <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Tags, separadas por vírgula (ex.: biologia, celula)" />
      {type === 'moc' && <input value={covers} onChange={(e) => setCovers(e.target.value)} placeholder="Tags que este MOC indexa (as notas com elas entram na lista automática)" />}
      <div className="text-[11.5px] text-muted">Vai para {({ atomic: '02-Notas', moc: '01-MOCs', project: '03-Projetos', reference: '04-Referencias', inbox: '00-Inbox' } as const)[type]}/ com o frontmatter completo e o modelo do tipo.</div>
      {err && <div className="text-[12.5px] text-red-400">{err}</div>}
      <div className="flex justify-end gap-2">
        <button className="btn" onClick={onClose}>Cancelar</button>
        <button className="btn btn-accent" disabled={!title.trim()} onClick={create}>
          <Plus size={13} /> Criar nota
        </button>
      </div>
    </Modal>
  )
}

function CaptureDialog({ vault, onClose, onDone }: { vault: string; onClose: () => void; onDone: (p: string) => void }) {
  const [text, setText] = useState('')
  const [err, setErr] = useState('')
  return (
    <Modal title="Captura rápida na Inbox" icon={<Inbox size={18} />} onClose={onClose} width={520}>
      <div className="text-[12.5px] text-muted">Cole uma ideia, link, trecho de conversa ou anotação crua. Depois, você ou a IA transformam em notas estruturadas.</div>
      <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} className="h-40" placeholder="Texto bruto…" />
      {err && <div className="text-[12.5px] text-red-400">{err}</div>}
      <div className="flex justify-end gap-2">
        <button className="btn" onClick={onClose}>Cancelar</button>
        <button className="btn btn-accent" disabled={!text.trim()} onClick={() => vcall<string>('capture', vault, text).then(onDone).catch((e) => setErr(e.message))}>
          <Inbox size={13} /> Guardar na Inbox
        </button>
      </div>
    </Modal>
  )
}

const HEALTH_LABEL: Record<string, string> = {
  frontmatter: 'Frontmatter incompleto ou inválido',
  brokenLinks: 'Links quebrados',
  orphans: 'Notas órfãs (sem nenhum link)',
  notInAnyMoc: 'Notas fora de qualquer MOC',
  duplicates: 'Títulos duplicados',
  similar: 'Conteúdo muito parecido (duplicata ou contradição?)',
  stale: 'Desatualizadas',
  staleInbox: 'Inbox parada há mais de 7 dias',
}
function HealthDialog({ vault, onClose, onOpen }: { vault: string; onClose: () => void; onOpen: (ref: string) => void }) {
  const [h, setH] = useState<any>(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    vcall('health', vault).then(setH).catch((e) => setErr(e.message))
  }, [vault])
  const refs = (item: any): string[] => (item.link ? [item.link] : item.notes || [])
  return (
    <Modal title={`Saúde do vault — ${vault}`} icon={<HeartPulse size={18} />} onClose={onClose} width={680}>
      {err && <div className="text-red-400 text-[13px]">{err}</div>}
      {!h && !err && <div className="flex items-center gap-2 text-muted text-[13px]"><Loader2 size={14} className="animate-spin" /> Analisando…</div>}
      {h && (
        <>
          <div className="text-[13px]">
            {h.notes} notas · {h.totalIssues ? `${h.totalIssues} ponto(s) de atenção` : 'nenhum problema encontrado'}
            {!h.semantic && <span className="text-muted"> · comparação por significado indisponível (usei semelhança de termos)</span>}
          </div>
          {Object.entries(h.issues as Record<string, any[]>)
            .filter(([, l]) => l.length)
            .map(([k, l]) => (
              <div key={k} data-health-group={k}>
                <div className="text-[10px] uppercase tracking-wider text-muted mb-1">
                  {HEALTH_LABEL[k] || k} ({l.length})
                </div>
                <div className="flex flex-col gap-1">
                  {l.map((it, i) => (
                    <div key={i} className="rounded-md border border-line px-2.5 py-1.5 text-[12.5px] flex flex-wrap gap-x-2 gap-y-0.5 items-baseline">
                      {refs(it).map((r) => (
                        <button key={r} className="text-accent hover:underline" onClick={() => onOpen(r)}>
                          {r}
                        </button>
                      ))}
                      <span className="text-muted">
                        {it.problems?.join(', ') || it.targets?.map((t: string) => `[[${t}]]`).join(', ') || it.hint || (it.days != null ? `${it.days} dias` : '') || (it.similarity ? `similaridade ${it.similarity}` : '') || it.summary || ''}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          <div className="text-[11.5px] text-muted">Para corrigir com IA: conecte o Claude e peça "rode vault_health e resolva o que for seguro, me perguntando o resto".</div>
        </>
      )}
    </Modal>
  )
}

function HistoryDialog({ vault, onClose }: { vault: string; onClose: () => void }) {
  const [lines, setLines] = useState<string[] | null>(null)
  useEffect(() => {
    vcall<string[]>('changelog', vault, 200).then(setLines)
  }, [vault])
  return (
    <Modal title={`Histórico — ${vault}`} icon={<History size={18} />} onClose={onClose} width={720}>
      <div className="text-[12px] text-muted">Toda alteração feita pelo app ou por um agente de IA fica em .ai/changelog.md, com quem fez e por quê.</div>
      <div className="flex flex-col gap-0.5 font-mono text-[11.5px]">{lines?.length ? lines.map((l, i) => <div key={i} className={l.includes('agente:') ? 'text-accent' : ''}>{l.slice(2)}</div>) : <div className="text-muted">Sem alterações registradas.</div>}</div>
    </Modal>
  )
}

/* ============================================================
   Triagem da Inbox
   ============================================================ */
type InboxItem = NoteBrief & { body: string; ageDays: number; words: number }
function TriageDialog({ vault, onClose, onOpen }: { vault: string; onClose: () => void; onOpen: (p: string) => void }) {
  const [data, setData] = useState<{ total: number; items: InboxItem[] } | null>(null)
  const [folder, setFolder] = useState('')
  const [cur, setCur] = useState(0)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [form, setForm] = useState<{ title: string; type: NoteBrief['type']; summary: string; tags: string } | null>(null)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')
  const load = useCallback(
    () =>
      vcall<{ total: number; items: InboxItem[] }>('inboxList', vault, { limit: 300, folder: folder || undefined })
        .then((d) => (setData(d), setCur((c) => Math.min(c, Math.max(0, d.items.length - 1)))))
        .catch((e) => setErr(e.message)),
    [vault, folder],
  )
  useEffect(() => {
    load()
  }, [load])
  const item = data?.items[cur]
  useEffect(() => setForm(null), [item?.path])
  const dismiss = (paths: string[]) =>
    vcall<{ dismissed: number }>('dismissInbox', vault, paths)
      .then((r) => (setMsg(`${r.dismissed} item(ns) descartado(s) — estão em 00-Inbox/_processados.`), setChecked(new Set()), load()))
      .catch((e) => setErr(e.message))
  const toNote = () =>
    form &&
    vcall<string>('processInbox', vault, item!.path, { title: form.title, type: form.type, summary: form.summary, tags: form.tags.split(/[,\s]+/).filter(Boolean), body: `# ${form.title}\n\n${form.summary}\n` })
      .then((p) => (setMsg(`Nota criada: ${p}`), load()))
      .catch((e) => setErr(e.message))
  const toggle = (p: string) =>
    setChecked((c) => {
      const n = new Set(c)
      if (n.has(p)) n.delete(p)
      else n.add(p)
      return n
    })
  const folders = ['', '00-Inbox/claude', '00-Inbox/claude-code', '00-Inbox/chatgpt', '00-Inbox/gemini']
  const allChecked = !!data && checked.size > 0 && checked.size === data.items.length
  return (
    <Modal title={`Triagem da Inbox — ${vault}`} icon={<ListChecks size={18} />} onClose={onClose} width={980}>
      <div className="text-[12px] text-muted">
        Decida item por item: <b>virar nota</b> (cria a nota estruturada e arquiva o original), <b>descartar</b> (vai para <code>_processados</code> sem nota) ou <b>pular</b>. Marque vários para descartar de uma vez. Com muitas conversas, peça também ao agente: <i>"faça a triagem da inbox do vault {vault}"</i>.
      </div>
      <div className="flex items-center gap-2 text-[12.5px]">
        <select value={folder} onChange={(e) => (setFolder(e.target.value), setCur(0))} aria-label="Pasta da inbox">
          {folders.map((f) => (
            <option key={f} value={f}>
              {f || 'Toda a inbox'}
            </option>
          ))}
        </select>
        <span className="text-muted" data-triage-total>
          {data ? `${data.total} item(ns)` : ''}
        </span>
        <span className="flex-1" />
        <button className="btn" disabled={!data?.items.length} onClick={() => setChecked(allChecked ? new Set() : new Set(data!.items.map((i) => i.path)))}>
          {allChecked ? 'Desmarcar todos' : 'Marcar todos'}
        </button>
        <button className="btn" disabled={!checked.size} onClick={() => confirm(`Descartar ${checked.size} item(ns)? Eles vão para 00-Inbox/_processados (nada é apagado).`) && dismiss([...checked])}>
          <X size={13} /> Descartar marcados ({checked.size})
        </button>
      </div>
      {err && <div className="text-[12.5px] text-red-400">{err}</div>}
      {msg && (
        <div className="text-[12.5px] text-green-400" data-triage-msg>
          {msg}
        </div>
      )}
      {!data ? (
        <Loader2 size={16} className="animate-spin" />
      ) : !data.items.length ? (
        <div className="text-[13px] text-muted py-6 text-center" data-triage-empty>
          A inbox está vazia.
        </div>
      ) : (
        <div className="flex gap-3" style={{ height: 440 }}>
          <div className="w-[300px] shrink-0 overflow-auto flex flex-col gap-0.5" data-triage-list>
            {data.items.map((it, i) => (
              <div key={it.path} className={'flex items-start gap-1.5 rounded-md px-1.5 py-1 text-[12.5px] cursor-pointer ' + (i === cur ? 'bg-panel2' : 'hover:bg-panel2/60')} onClick={() => setCur(i)} data-triage-item={it.path}>
                <input type="checkbox" className="mt-0.5" checked={checked.has(it.path)} onClick={(e) => e.stopPropagation()} onChange={() => toggle(it.path)} aria-label={'Marcar ' + it.title} />
                <div className="min-w-0">
                  <div className="truncate">{it.title}</div>
                  <div className="text-[11px] text-muted">
                    {it.ageDays} dia(s) · {it.words} palavras
                  </div>
                </div>
              </div>
            ))}
            {data.total > data.items.length && <div className="text-[11px] text-muted px-2 py-1">Mostrando {data.items.length} de {data.total}. Ao terminar estes, os próximos aparecem.</div>}
          </div>
          {item && (
            <div className="flex-1 min-w-0 flex flex-col gap-2">
              <div className="font-semibold text-[14px] truncate">{item.title}</div>
              {item.summary && <div className="text-[12.5px] text-muted">{item.summary}</div>}
              <pre className="flex-1 overflow-auto rounded-md border border-line p-2 text-[12px] whitespace-pre-wrap font-sans" data-triage-preview>
                {item.body.slice(0, 6000)}
              </pre>
              {form ? (
                <div className="rounded-md border border-line p-2 flex flex-col gap-1.5" data-triage-form>
                  <div className="flex gap-1.5">
                    <input className="flex-1 text-[13px]" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Título da nota" aria-label="Título da nota" />
                    <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as NoteBrief['type'] })} aria-label="Tipo da nota">
                      {(['atomic', 'reference', 'project', 'moc'] as const).map((t) => (
                        <option key={t} value={t}>
                          {TYPE_LABEL[t]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <input className="text-[13px]" value={form.summary} onChange={(e) => setForm({ ...form, summary: e.target.value })} placeholder="Resumo: 1–2 frases com o que vale guardar" aria-label="Resumo da nota" />
                  <input className="text-[13px]" value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} placeholder="tags, separadas por vírgula" aria-label="Tags da nota" />
                  <div className="flex justify-end gap-2">
                    <button className="btn" onClick={() => setForm(null)}>
                      Cancelar
                    </button>
                    <button className="btn btn-accent" disabled={!form.title.trim() || !form.summary.trim()} onClick={toNote}>
                      <Check size={13} /> Criar nota e arquivar o original
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex gap-2 flex-wrap">
                  <button className="btn btn-accent" onClick={() => setForm({ title: item.title, type: 'atomic', summary: item.summary || '', tags: item.tags.filter((t) => t !== 'conversa-importada').join(', ') })}>
                    <FilePlus2 size={13} /> Virar nota
                  </button>
                  <button className="btn" onClick={() => dismiss([item.path])}>
                    <X size={13} /> Descartar
                  </button>
                  <button className="btn" disabled={cur >= data.items.length - 1} onClick={() => setCur(cur + 1)}>
                    <ChevronRight size={13} /> Pular
                  </button>
                  <span className="flex-1" />
                  <button className="btn" onClick={() => onOpen(item.path)}>
                    <FileText size={13} /> Abrir no editor
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}

/** diferença linha a linha (para mostrar o que mudou entre uma versão e a atual) */
function lineDiff(a: string, b: string): { t: ' ' | '-' | '+'; s: string }[] {
  const A = a.split('\n'), B = b.split('\n')
  if (A.length * B.length > 4_000_000) return [...A.map((s) => ({ t: '-' as const, s })), ...B.map((s) => ({ t: '+' as const, s }))]
  const L = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1))
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const out: { t: ' ' | '-' | '+'; s: string }[] = []
  let i = 0, j = 0
  while (i < A.length || j < B.length) {
    if (i < A.length && j < B.length && A[i] === B[j]) out.push({ t: ' ', s: A[i++] }), j++
    else if (j < B.length && (i >= A.length || L[i][j + 1] >= L[i + 1][j])) out.push({ t: '+', s: B[j++] })
    else out.push({ t: '-', s: A[i++] })
  }
  return out
}

type Version = { id: string; at: string; replacedBy: string; size: number }
function VersionsDialog({ vault, note, currentRaw, dirty, onClose, onRestored }: { vault: string; note: string; currentRaw: string; dirty: boolean; onClose: () => void; onRestored: () => void }) {
  const [list, setList] = useState<Version[] | null>(null)
  const [sel, setSel] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [err, setErr] = useState('')
  useEffect(() => {
    vcall<Version[]>('versions', vault, note).then((l) => (setList(l), l[0] && setSel(l[0].id))).catch((e) => setErr(e.message))
  }, [vault, note])
  useEffect(() => {
    if (sel) vcall<string>('readVersion', vault, note, sel).then(setText).catch((e) => setErr(e.message))
  }, [sel, vault, note])
  const diff = useMemo(() => (sel && text ? lineDiff(text, currentRaw) : []), [text, currentRaw, sel])
  const changed = diff.filter((d) => d.t !== ' ').length
  return (
    <Modal title={`Versões — ${note}`} icon={<History size={18} />} onClose={onClose} width={900}>
      <div className="text-[12px] text-muted">
        Antes de cada alteração (sua, de um agente de IA ou de uma importação), o app guarda a versão anterior em <code>.ai/versions</code> — as 40 mais recentes de cada nota. Em vermelho, o que a versão escolhida tinha e a atual não tem; em verde, o que entrou depois.
      </div>
      {err && <div className="text-[12.5px] text-red-400">{err}</div>}
      {!list ? (
        <Loader2 size={16} className="animate-spin" />
      ) : !list.length ? (
        <div className="text-[13px] text-muted" data-versions-empty>Esta nota ainda não tem versões anteriores.</div>
      ) : (
        <div className="flex gap-3 min-h-0" style={{ height: 420 }}>
          <div className="w-[250px] shrink-0 overflow-auto flex flex-col gap-1" data-versions>
            {list.map((v) => (
              <button key={v.id} className={'text-left rounded-md px-2 py-1.5 text-[12.5px] ' + (sel === v.id ? 'bg-panel2' : 'hover:bg-panel2/60')} onClick={() => setSel(v.id)}>
                <div>{new Date(v.at).toLocaleString('pt-BR')}</div>
                <div className={'text-[11px] ' + (v.replacedBy.startsWith('agente:') ? 'text-accent' : 'text-muted')}>substituída por {v.replacedBy}</div>
              </button>
            ))}
          </div>
          <div className="flex-1 min-w-0 overflow-auto rounded-md border border-line font-mono text-[11.5px] p-2" data-version-diff>
            {!changed ? <div className="text-muted">Igual à versão atual.</div> : diff.map((d, i) => (
              <div key={i} className={d.t === '-' ? 'bg-red-500/15 text-red-300' : d.t === '+' ? 'bg-green-500/15 text-green-300' : 'text-muted'} style={{ whiteSpace: 'pre-wrap' }}>
                {d.t} {d.s}
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="flex justify-end gap-2 items-center">
        {dirty && <span className="text-[12px] text-amber-500 mr-auto">Você tem uma edição ainda não salva nesta nota; restaurar vai descartá-la.</span>}
        <button className="btn" onClick={onClose}>Fechar</button>
        <button className="btn btn-accent" disabled={!sel || !list?.length} onClick={() => sel && confirm('Voltar a nota para esta versão? A versão atual também fica guardada.') && vcall('restoreVersion', vault, note, sel).then(onRestored).catch((e) => setErr(e.message))}>
          <History size={13} /> Restaurar esta versão
        </button>
      </div>
    </Modal>
  )
}

/* ============================================================
   Notas para a IA (dentro da nota) e instruções do vault (AGENTS.md)
   ============================================================ */
const ANNOT_RE = /^>[ \t]*\[!nota-para-ia\][+-]?([^\n]*)(?:\n|$)((?:>[^\n]*(?:\n|$))*)/gim
function findAiNotes(raw: string) {
  const masked = raw.replace(/```[\s\S]*?```|`[^`\n]*`/g, (m) => m.replace(/[^\n]/g, ' '))
  return [...masked.matchAll(ANNOT_RE)].map((m) => {
    let title = m[1].trim()
    let text = m[2].split('\n').map((l) => l.replace(/^>[ \t]?/, '')).join('\n').trim()
    if (!text) (text = title), (title = '')
    return { title, text, start: m.index!, end: m.index! + m[0].length }
  })
}
const todayStr = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function AiNotesPanel({ raw, onChange, onInstructions }: { raw: string; onChange: (raw: string) => void; onInstructions: () => void }) {
  const [text, setText] = useState('')
  const notes = useMemo(() => findAiNotes(raw), [raw])
  const add = () => {
    const block = `> [!nota-para-ia] ${todayStr()}\n` + text.trim().split(/\r?\n/).map((l) => '> ' + l).join('\n')
    onChange(raw.replace(/\s*$/, '') + '\n\n' + block + '\n')
    setText('')
  }
  const remove = (i: number) => {
    const n = notes[i]
    onChange((raw.slice(0, n.start).replace(/\s*$/, '') + '\n\n' + raw.slice(n.end).replace(/^\s*/, '')).replace(/\s*$/, '') + '\n')
  }
  return (
    <div className="flex flex-col gap-3" data-ai-notes>
      <div className="text-[12px] text-muted">
        Observações suas sobre esta nota que a IA lê sempre que abrir ou achar a nota (ex.: "está desatualizada", "confie mais nesta", "não mude esta parte"). Ficam no próprio .md, como um quadro <code>[!nota-para-ia]</code> que o Obsidian também mostra. A IA não consegue criar, mudar nem apagar esses quadros.
      </div>
      <textarea value={text} onChange={(e) => setText(e.target.value)} className="h-24 text-[13px]" placeholder="O que a IA deve saber sobre esta nota…" aria-label="Nova nota para a IA" />
      <button className="btn btn-accent self-start" disabled={!text.trim()} onClick={add}>
        <StickyNote size={13} /> Adicionar nota para a IA
      </button>
      <div className="flex flex-col gap-2">
        {notes.length ? (
          notes.map((n, i) => (
            <div key={i} className="rounded-md border border-accent/40 bg-accent/5 p-2 text-[12.5px]" data-ai-note>
              <div className="flex items-center gap-1 text-[11px] text-muted">
                {n.title || 'sem data'}
                <button className="icon-btn !w-6 !h-6 ml-auto" title="Remover esta nota para a IA" onClick={() => confirm('Remover esta nota para a IA?') && remove(i)}>
                  <X size={12} />
                </button>
              </div>
              <div className="whitespace-pre-wrap">{n.text}</div>
            </div>
          ))
        ) : (
          <div className="text-xs text-muted">Esta nota ainda não tem notas para a IA.</div>
        )}
      </div>
      <button className="btn self-start" onClick={onInstructions}>
        <ScrollText size={13} /> Instruções para o vault inteiro
      </button>
    </div>
  )
}

function InstructionsDialog({ vault, onClose }: { vault: string; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null)
  const [msg, setMsg] = useState('')
  useEffect(() => {
    vcall<string>('instructions', vault).then((t) => setText(t)).catch((e) => setMsg(e.message))
  }, [vault])
  return (
    <Modal title={`Instruções para a IA — ${vault}`} icon={<ScrollText size={18} />} onClose={onClose} width={640}>
      <div className="text-[12.5px] text-muted">
        Vale para o vault inteiro e tem prioridade sobre as regras padrão: como organizar e indexar, quais tags são a mesma coisa, o que nunca mexer, quais assuntos importam. Fica no <code>AGENTS.md</code> da pasta do vault, que também é lido por Codex, Claude Code e Gemini CLI quando abrem a pasta, e chega aos agentes conectados no início de cada conversa.
      </div>
      {text == null ? (
        <Loader2 size={16} className="animate-spin" />
      ) : (
        <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} className="h-56 text-[13px]" aria-label="Instruções para a IA" placeholder={'Ex.:\n- "estudo" e "estudos" são a mesma tag: use "estudos".\n- Não altere nada em 03-Projetos/cliente-x.\n- Ao resumir conversas importadas, guarde só decisões e ideias.'} />
      )}
      {msg && <div className="text-[12.5px] text-red-400">{msg}</div>}
      <div className="flex justify-end gap-2">
        <button className="btn" onClick={onClose}>Cancelar</button>
        <button className="btn btn-accent" disabled={text == null} onClick={() => vcall('setInstructions', vault, text).then(onClose).catch((e) => setMsg(e.message))}>
          <Check size={13} /> Salvar
        </button>
      </div>
    </Modal>
  )
}

type Missing = { filename: string; category: string; url: string | null }
type ImportResult = {
  kind: string
  kinds?: { kind: string; created: number; updated: number }[]
  file: string
  total: number
  created: number
  updated: number
  unchanged: number
  processed: number
  empty: number
  redacted: number
  folder: string
  first: string | null
  missing?: Missing[]
  backup?: { done: boolean; folder?: string; reason?: string } | null
  needDownload?: boolean
  paths?: string[]
}
const KIND_LABEL: Record<string, string> = { claude: 'Claude', 'claude-code': 'Claude Code', chatgpt: 'ChatGPT', gemini: 'Gemini' }
const CATEGORY_LABEL: Record<string, string> = { conversations: 'conversas', projects: 'projetos', design_chats: 'conversas de design', claude_code_cloud: 'Claude Code na nuvem' }

function MissingFiles({ missing, folder, onRetry, busy }: { missing: Missing[]; folder?: string; onRetry?: () => void; busy: boolean }) {
  const [opened, setOpened] = useState(0)
  const urls = missing.map((m) => m.url).filter(Boolean) as string[]
  return (
    <div className="rounded-md border border-accent/40 bg-accent/5 px-3 py-2 text-[12.5px] flex flex-col gap-1.5" data-import-missing>
      <div>
        A exportação nova do Claude vem em partes: o <code>manifest-….json</code> só lista os arquivos. Baixe estes .zip para a mesma pasta do manifesto{folder ? <> (<code>{folder}</code>)</> : null}:
      </div>
      <ul className="list-disc pl-5">
        {missing.map((m) => (
          <li key={m.filename}>
            <code>{m.filename}</code> — {CATEGORY_LABEL[m.category] || m.category}
          </li>
        ))}
      </ul>
      <div className="text-muted">Os links valem 24 h e podem parar de funcionar depois de usados: baixe cada arquivo até o fim. Se expirarem, peça a exportação de novo no Claude.</div>
      <div className="flex gap-2 flex-wrap">
        {urls.length > 0 && (
          <button className="btn btn-accent" onClick={() => vcall<number>('openExportLinks', urls).then(setOpened)}>
            <FolderOpen size={13} /> Abrir os {urls.length} links de download no navegador
          </button>
        )}
        {onRetry && (
          <button className="btn" disabled={busy} onClick={onRetry}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Já baixei — importar
          </button>
        )}
      </div>
      {opened > 0 && <div className="text-muted">{opened} link(s) aberto(s) no navegador. Quando os downloads terminarem, clique em "Já baixei — importar".</div>}
    </div>
  )
}

function ImportClaudeDialog({ vault, onClose, onImported, onOpen }: { vault: string; onClose: () => void; onImported: () => void; onOpen: (p: string) => void }) {
  const [tab, setTab] = useState<'file' | 'code'>('file')
  const [redact, setRedact] = useState(true)
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState<ImportResult | null>(null)
  const [err, setErr] = useState('')
  const [cc, setCc] = useState<{ root: string; sessions: number; projects: number; sizeMb: number } | null>(null)
  useEffect(() => {
    if (tab === 'code' && !cc) vcall<any>('claudeCodeInfo').then(setCc).catch((e) => setErr(e.message))
  }, [tab, cc])
  const run = (p: Promise<ImportResult | null>) => {
    setBusy(true)
    setErr('')
    p.then((r) => {
      if (!r) return
      setRes(r)
      if (!r.needDownload) onImported()
    })
      .catch((e) => setErr(e.message))
      .finally(() => setBusy(false))
  }
  const done = res && !res.needDownload ? res : null
  return (
    <Modal title="Importar conversas de IAs" icon={<MessagesSquare size={18} />} onClose={onClose} width={660}>
      <div className="flex rounded-md border border-line overflow-hidden text-[12.5px] self-start">
        <button className={'px-3 py-1 ' + (tab === 'file' ? 'bg-panel2 text-fg' : 'text-muted')} onClick={() => (setTab('file'), setRes(null))}>
          Arquivo exportado (Claude, ChatGPT, Gemini)
        </button>
        <button className={'px-3 py-1 ' + (tab === 'code' ? 'bg-panel2 text-fg' : 'text-muted')} onClick={() => (setTab('code'), setRes(null))}>
          Claude Code (deste PC)
        </button>
      </div>
      {tab === 'file' ? (
        <div className="text-[12.5px] flex flex-col gap-1.5">
          <div>
            <b>Claude</b> (site ou app): Configurações → Privacidade → <b>Exportar dados</b>. Chega um e-mail com um arquivo <code>manifest-….json</code> e os links das partes (<code>conversations-000.zip</code>, <code>projects-000.zip</code>…). Escolha o manifesto: o app procura as partes na mesma pasta e, se faltar alguma, mostra os links. Também dá para escolher os .zip direto (vários de uma vez). O formato antigo, um .zip só, continua funcionando.
          </div>
          <div>
            <b>ChatGPT</b>: Configurações → Controles de dados → <b>Exportar dados</b>. Chega um link por e-mail; baixe o <b>.zip</b>.
          </div>
          <div>
            <b>Gemini</b>: em takeout.google.com, marque só <b>Minha atividade</b> → "Apps do Gemini", e em "Vários formatos" escolha <b>JSON</b>. Importe o .zip ou o <code>MyActivity.json</code>. O Google não separa as conversas, então vira uma nota por dia.
          </div>
          <div className="text-muted">O app descobre sozinho de qual IA é cada arquivo. Pode importar de novo depois: as repetidas são puladas e as que continuaram são atualizadas.</div>
        </div>
      ) : (
        <div className="text-[12.5px] flex flex-col gap-1.5">
          <div>Lê as sessões que o Claude Code guarda neste computador e cria uma nota por sessão em <code>00-Inbox/claude-code</code>: o que você pediu, o que ele respondeu e quais ferramentas usou (sem os resultados das ferramentas).</div>
          {cc ? (
            <div className="text-muted" data-cc-info>
              {cc.sessions} sessão(ões) em {cc.projects} projeto(s) · {cc.sizeMb} MB em <code>{cc.root}</code>
            </div>
          ) : (
            <Loader2 size={14} className="animate-spin" />
          )}
          <div className="text-muted">Para salvar as próximas sessões sozinho, use "Conectar IA" → Claude Code → "Salvar sessões no vault automaticamente".</div>
        </div>
      )}
      <label className="flex items-center gap-2 text-[12.5px]">
        <input type="checkbox" checked={redact} onChange={(e) => setRedact(e.target.checked)} /> Tampar dados sensíveis (senhas, chaves de API, tokens, CPFs e cartões) antes de gravar
      </label>
      <div className="text-[12px] rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2" data-import-warning>
        As conversas ficam em texto puro na pasta do vault. A detecção de dados sensíveis pega os formatos mais comuns, mas não tudo: revise a Inbox antes de pedir para a IA processar. Depois de importar, apague os arquivos baixados dos Downloads.
      </div>
      {err && <div className="text-[12.5px] text-red-400">{err}</div>}
      {res?.needDownload && <MissingFiles missing={res.missing || []} folder={(res as any).folder} busy={busy} onRetry={() => run(vcall<ImportResult>('importFile', vault, res.paths, { redact }))} />}
      {done && (
        <div className="text-[12.5px] rounded-md border border-line px-3 py-2 flex flex-col gap-0.5" data-import-result>
          <div>
            <b>{(done.kinds?.map((k) => KIND_LABEL[k.kind] || k.kind) || [KIND_LABEL[done.kind] || done.kind]).join(' + ')}</b> · {done.file}: {done.total} conversa(s).
          </div>
          <div>
            <b>{done.created}</b> nova(s) · <b>{done.updated}</b> atualizada(s) · {done.unchanged} já estavam iguais · {done.processed} já processada(s) · {done.empty} sem texto na exportação
          </div>
          {redact && <div className={done.redacted ? 'text-amber-500' : 'text-muted'}>{done.redacted ? `${done.redacted} dado(s) sensível(is) tampado(s).` : 'Nenhum dado sensível encontrado.'}</div>}
          {done.backup && (
            <div className={done.backup.done ? 'text-green-400' : 'text-amber-500'} data-import-backup>
              {done.backup.done ? 'Backup feito: as conversas já estão na pasta de backup.' : `Ainda sem backup (${done.backup.reason}). Conecte uma pasta em "Backup dos vaults".`}
            </div>
          )}
          <div className="text-muted">Próximo passo: "Triagem" para decidir o que vira nota.</div>
        </div>
      )}
      {done?.missing && done.missing.length > 0 && <MissingFiles missing={done.missing} busy={busy} />}
      <div className="flex justify-end gap-2">
        {done?.first && (
          <button className="btn" onClick={() => onOpen(done.first!)}>
            <FileText size={13} /> Abrir a primeira
          </button>
        )}
        {done && (
          <button className="btn" onClick={() => vcall('reveal', vault, done.folder + '/x.md')}>
            <FolderOpen size={13} /> Abrir a pasta
          </button>
        )}
        <button className="btn" onClick={onClose}>
          {done ? 'Fechar' : 'Cancelar'}
        </button>
        {tab === 'file' ? (
          <button className="btn btn-accent" disabled={busy} onClick={() => run(vcall<ImportResult | null>('importFile', vault, null, { redact }))}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <MessagesSquare size={13} />} {res ? 'Escolher outro arquivo…' : 'Escolher arquivo(s)…'}
          </button>
        ) : (
          <button className="btn btn-accent" disabled={busy || !cc?.sessions} onClick={() => run(vcall<ImportResult>('importClaudeCode', vault, { redact }))}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <MessagesSquare size={13} />} Importar sessões do Claude Code
          </button>
        )}
      </div>
    </Modal>
  )
}

type AgentKey = 'claude-desktop' | 'claude-code' | 'openbot' | 'gemini' | 'antigravity' | 'codex' | 'hermes' | 'other'
const AGENTS: [AgentKey, string][] = [
  ['claude-desktop', 'Claude Desktop'],
  ['claude-code', 'Claude Code'],
  ['openbot', 'OpenBot'],
  ['gemini', 'Gemini CLI'],
  ['antigravity', 'Antigravity'],
  ['codex', 'Codex'],
  ['hermes', 'Hermes'],
  ['other', 'Outro (MCP)'],
]

function CopyBlock({ id, text, copied, onCopy, label = 'Copiar' }: { id: string; text: string; copied: string; onCopy: (k: string, t: string) => void; label?: string }) {
  return (
    <div className="flex flex-col gap-1">
      <pre className="text-[11px] font-mono bg-panel2 rounded p-2 whitespace-pre-wrap break-all max-h-48 overflow-auto">{text}</pre>
      <button className="btn self-start" onClick={() => onCopy(id, text)}>
        {copied === id ? <Check size={13} /> : <ClipboardCopy size={13} />} {copied === id ? 'Copiado' : label}
      </button>
    </div>
  )
}

function ClaudeCodeAutoSave({ onMsg }: { onMsg: (m: string) => void }) {
  const [st, setSt] = useState<{ vault: string | null; lastSync: number; hookInstalled: boolean; settingsPath: string } | null>(null)
  const [vaults, setVaults] = useState<string[]>([])
  const [pick, setPick] = useState('')
  const load = () => vcall<any>('claudeCodeAuto').then((s) => (setSt(s), setPick((p) => p || s.vault || ''))).catch((e) => onMsg(e.message))
  useEffect(() => {
    load()
    vcall<{ vaults: VaultInfo[]; active: string | null }>('list').then((l) => (setVaults(l.vaults.map((v) => v.name)), setPick((p) => p || l.active || l.vaults[0]?.name || '')))
  }, [])
  if (!st) return <Loader2 size={14} className="animate-spin" />
  const on = !!st.vault && st.hookInstalled
  return (
    <div className="rounded-md border border-line p-2 flex flex-col gap-1.5" data-cc-auto>
      <div className="font-semibold text-[12.5px]">Salvar sessões no vault automaticamente</div>
      <div className="text-[12px] text-muted">
        Ao terminar cada sessão do Claude Code, ela vira uma nota em <code>00-Inbox/claude-code</code> do vault escolhido (com dados sensíveis tampados). O app acrescenta um gatilho "SessionEnd" em <code>{st.settingsPath}</code> (guarda uma cópia do arquivo antes) e também traz as sessões novas quando você abre o app.
      </div>
      <div className="flex items-center gap-2 flex-wrap text-[12.5px]">
        <select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Vault para as sessões do Claude Code">
          {vaults.map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
        {on ? (
          <>
            <span className="text-green-400" data-cc-auto-on>
              Ligado: salvando em "{st.vault}"
            </span>
            {pick !== st.vault && (
              <button className="btn" onClick={() => vcall('setClaudeCodeAuto', pick).then(load).catch((e) => onMsg(e.message))}>
                Trocar para "{pick}"
              </button>
            )}
            <button className="btn" onClick={() => vcall<any>('syncClaudeCodeNow').then((r) => (onMsg(`Sessões do Claude Code: ${r.created || 0} nova(s), ${r.updated || 0} atualizada(s).`), load())).catch((e) => onMsg(e.message))}>
              <RefreshCw size={13} /> Sincronizar agora
            </button>
            <button className="btn" onClick={() => confirm('Desligar o salvamento automático? O gatilho do Notepad Everywhere sai do settings.json do Claude Code (os outros ficam).') && vcall('setClaudeCodeAuto', null).then(load).catch((e) => onMsg(e.message))}>
              Desligar
            </button>
          </>
        ) : (
          <button className="btn btn-accent" disabled={!pick} onClick={() => confirm(`Ligar o salvamento automático das sessões do Claude Code no vault "${pick}"? O app vai acrescentar um gatilho no settings.json do Claude Code.`) && vcall('setClaudeCodeAuto', pick).then(load).catch((e) => onMsg(e.message))}>
            <Plus size={13} /> Ligar
          </button>
        )}
      </div>
      {st.lastSync > 0 && <div className="text-[11px] text-muted">Última sincronização: {new Date(st.lastSync).toLocaleString('pt-BR')}</div>}
    </div>
  )
}

function ConnectDialog({ onClose }: { onClose: () => void }) {
  const [cfg, setCfg] = useState<any>(null)
  const [msg, setMsg] = useState('')
  const [copied, setCopied] = useState('')
  const [agent, setAgent] = useState<AgentKey>('claude-desktop')
  useEffect(() => {
    vcall('mcpConfig').then(setCfg)
  }, [])
  const copy = (k: string, t: string) => navigator.clipboard.writeText(t).then(() => setCopied(k))
  const install = (method: string, label: string, restart: string) =>
    confirm(`Adicionar o servidor "notepad-vaults" à configuração do ${label}? Uma cópia do arquivo atual é guardada antes.`) &&
    vcall<any>(method)
      .then((r) => setMsg(`Pronto: configuração gravada em ${r.path}${r.backup ? ` (cópia anterior: ${r.backup})` : ''}. ${restart}`))
      .catch((e) => setMsg(e.message))
  const a = cfg?.agents
  return (
    <Modal title="Conectar um agente de IA aos vaults" icon={<Sparkles size={18} />} onClose={onClose} width={780}>
      <div className="text-[12.5px]">
        O app traz um servidor <b>MCP</b> (local, sem internet e sem chave de API): o agente passa a ler, buscar, escrever e ligar notas nos seus vaults, seguindo as regras e as suas instruções de cada vault e citando as notas que usou. Funciona com qualquer agente que aceite servidores MCP locais (stdio).
      </div>
      <div className="flex flex-wrap gap-1" role="tablist" aria-label="Agente">
        {AGENTS.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={agent === k} className={'btn !py-0.5 text-[12px] ' + (agent === k ? 'btn-on' : '')} onClick={() => (setAgent(k), setMsg(''))}>
            {l}
          </button>
        ))}
      </div>
      {!cfg ? (
        <Loader2 size={16} className="animate-spin" />
      ) : (
        <div className="rounded-lg border border-line p-3 flex flex-col gap-2 text-[12.5px]" data-connect-agent={agent}>
          {agent === 'claude-desktop' && (
            <>
              <div className="text-muted">Acrescenta o servidor em {cfg.claudeDesktopConfigPath} (uma cópia do arquivo atual é guardada antes). Depois, feche e abra o Claude Desktop.</div>
              <div className="flex gap-2">
                <button className="btn btn-accent" onClick={() => install('installClaudeDesktop', 'Claude Desktop', 'Feche e abra o Claude Desktop.')}>
                  <Plus size={13} /> Adicionar ao Claude Desktop
                </button>
                <button className="btn" onClick={() => copy('json', cfg.claudeDesktopJson)}>
                  {copied === 'json' ? <Check size={13} /> : <ClipboardCopy size={13} />} Copiar JSON
                </button>
              </div>
            </>
          )}
          {agent === 'claude-code' && (
            <>
              <div className="text-muted">Rode este comando num terminal (uma vez):</div>
              <CopyBlock id="cc" text={cfg.claudeCodeCommand} copied={copied} onCopy={copy} label="Copiar comando" />
              <ClaudeCodeAutoSave onMsg={setMsg} />
            </>
          )}
          {agent === 'openbot' && (
            <>
              <div className="text-muted">No OpenBot: Configurações → MCP → adicionar servidor. Escolha o tipo <b>stdio</b> (comando local) e preencha os campos com o que está abaixo. Se ele pedir os argumentos um por linha, use um só: o caminho do script. As variáveis de ambiente são opcionais: se o OpenBot não tiver esse campo, ou ignorar o que você colar, o servidor funciona do mesmo jeito.</div>
              {(
                [
                  ['Nome', a.fields.name],
                  ['Comando', a.fields.command],
                  ['Argumentos', a.fields.args],
                  ['Variáveis de ambiente (uma por linha, NOME=valor)', a.fields.env],
                ] as const
              ).map(([l, t]) => (
                <div key={l} className="flex flex-col gap-0.5">
                  <div className="font-semibold text-[12px]">{l}</div>
                  <CopyBlock id={'ob-' + l} text={t} copied={copied} onCopy={copy} />
                </div>
              ))}
              <details>
                <summary className="cursor-pointer text-muted">Se o OpenBot pedir um JSON</summary>
                <CopyBlock id="ob-json" text={a.json} copied={copied} onCopy={copy} />
              </details>
            </>
          )}
          {agent === 'gemini' && (
            <>
              <div className="text-muted">Acrescenta o servidor em {a.gemini.path} (uma cópia é guardada antes). Depois, abra o Gemini CLI de novo e confira com <code>/mcp</code>.</div>
              <div className="flex gap-2">
                <button className="btn btn-accent" onClick={() => install('installGemini', 'Gemini CLI', 'Abra o Gemini CLI de novo.')}>
                  <Plus size={13} /> Adicionar ao Gemini CLI
                </button>
              </div>
              <details>
                <summary className="cursor-pointer text-muted">Ou copie e cole você mesmo em "mcpServers"</summary>
                <CopyBlock id="gem" text={a.gemini.json} copied={copied} onCopy={copy} />
              </details>
            </>
          )}
          {agent === 'antigravity' && (
            <>
              <div className="text-muted">
                No Antigravity: no painel do agente, menu <b>…</b> → <b>MCP Servers</b> → <b>Manage MCP Servers</b> → <b>View raw config</b>. Cole a entrada <code>"notepad-vaults"</code> dentro de <code>"mcpServers"</code> (sem apagar os que já estão lá), salve e recarregue.
              </div>
              <CopyBlock id="ag" text={a.json} copied={copied} onCopy={copy} label="Copiar JSON" />
            </>
          )}
          {agent === 'codex' && (
            <>
              <div className="text-muted">Acrescenta a seção abaixo em {a.codex.path} (uma cópia é guardada antes). Vale para o Codex CLI e para a extensão do Codex no VS Code.</div>
              <div className="flex gap-2">
                <button className="btn btn-accent" onClick={() => install('installCodex', 'Codex', 'Abra o Codex de novo.')}>
                  <Plus size={13} /> Adicionar ao Codex
                </button>
              </div>
              <CopyBlock id="codex" text={a.codex.toml} copied={copied} onCopy={copy} label="Copiar TOML" />
            </>
          )}
          {agent === 'hermes' && (
            <>
              <div className="text-muted">
                Acrescente em <code>{a.hermes.path}</code>. Se o arquivo já tiver <code>mcp_servers:</code>, copie só o bloco <code>notepad-vaults</code> para dentro dele. Depois, reinicie o Hermes.
              </div>
              <CopyBlock id="hermes" text={a.hermes.yaml} copied={copied} onCopy={copy} label="Copiar YAML" />
            </>
          )}
          {agent === 'other' && (
            <>
              <div className="text-muted">Para qualquer agente que aceite servidores MCP locais (stdio): este é o formato "mcpServers" usado pela maioria. Os vaults também têm um <code>AGENTS.md</code> na pasta, para agentes que só leem arquivos.</div>
              <CopyBlock id="other" text={a.json} copied={copied} onCopy={copy} label="Copiar JSON" />
              <div className="text-muted">O ChatGPT no navegador só aceita servidores na internet (HTTPS), então não conecta a este servidor local.</div>
            </>
          )}
        </div>
      )}
      {msg && <div className="text-[12.5px] rounded-md px-3 py-2 bg-panel2 border border-line break-all" data-connect-msg>{msg}</div>}
      <div className="text-[11.5px] text-muted">
        Ferramentas: vault_context, note_search, note_read, graph_traverse, note_write, note_link, note_move, note_archive, note_versions, note_restore, inbox_capture, inbox_list, inbox_process, inbox_dismiss, link_suggest, vault_health, moc_update, changelog_read, vault_list, vault_use, vault_create.
      </div>
    </Modal>
  )
}

/* ============================================================
   Backup dos vaults (na mesma pasta do backup do app)
   ============================================================ */
function VaultBackupDialog({ onClose, onRestored }: { onClose: () => void; onRestored: (name: string) => void }) {
  const [info, setInfo] = useState<{ folder: string | null; vaults: { name: string; notes: number; last: string | null; alreadyHere: boolean }[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const load = () => vcall<any>('vaultBackups').then(setInfo).catch((e) => setMsg(e.message))
  useEffect(() => {
    load()
  }, [])
  return (
    <Modal title="Backup dos vaults" icon={<DatabaseBackup size={18} />} onClose={onClose} width={620}>
      <div className="text-[12.5px] text-muted">
        Os vaults são copiados para a mesma pasta do backup do app (OneDrive, Google Drive ou outra), em <code>Vaults/&lt;nome&gt;</code>, toda vez que o backup automático roda. É um espelho: os arquivos .md ficam abertos, dá para abrir no Obsidian. As versões anteriores das notas (<code>.ai/versions</code>) vão junto.
      </div>
      {!info ? (
        <Loader2 size={16} className="animate-spin" />
      ) : !info.folder ? (
        <div className="text-[12.5px] text-amber-500" data-vault-backup-nofolder>
          Nenhuma pasta de backup conectada. Conecte uma no menu de Backup do app (fora dos Vaults) e volte aqui.
        </div>
      ) : (
        <>
          <div className="text-[12px]">
            Pasta: <code>{info.folder}</code>
          </div>
          <div className="flex flex-col gap-1" data-vault-backups>
            {info.vaults.length ? (
              info.vaults.map((v) => (
                <div key={v.name} className="flex items-center gap-2 rounded-md border border-line px-2 py-1.5 text-[12.5px]">
                  <span className="font-semibold">{v.name}</span>
                  <span className="text-muted">
                    {v.notes} nota(s){v.last ? ` · ${new Date(v.last).toLocaleString('pt-BR')}` : ''}
                  </span>
                  <span className="flex-1" />
                  {v.alreadyHere ? (
                    <span className="text-[11px] text-muted">já está neste PC</span>
                  ) : (
                    <button className="btn" onClick={() => vcall<{ name: string }>('restoreVaultBackup', v.name).then((r) => (setMsg(`Vault "${r.name}" restaurado.`), onRestored(r.name))).catch((e) => setMsg(e.message))}>
                      <ArchiveRestore size={13} /> Restaurar neste PC
                    </button>
                  )}
                </div>
              ))
            ) : (
              <div className="text-[12.5px] text-muted">Nenhum vault no backup ainda.</div>
            )}
          </div>
        </>
      )}
      {msg && <div className="text-[12.5px]" data-vault-backup-msg>{msg}</div>}
      <div className="flex justify-end gap-2">
        <button className="btn" onClick={onClose}>
          Fechar
        </button>
        <button
          className="btn btn-accent"
          disabled={busy || !info?.folder}
          onClick={() => {
            setBusy(true)
            vcall<{ vaults: { name: string; copied: number; removed: number }[] }>('backupVaults')
              .then((r) => (setMsg(`Backup feito: ${r.vaults.map((v) => `${v.name} (${v.copied} arquivo(s) copiado(s))`).join(', ') || 'nenhum vault'}.`), load()))
              .catch((e) => setMsg(e.message))
              .finally(() => setBusy(false))
          }}
        >
          {busy ? <Loader2 size={13} className="animate-spin" /> : <DatabaseBackup size={13} />} Fazer backup dos vaults agora
        </button>
      </div>
    </Modal>
  )
}
