// Validação do servidor MCP dos Vaults de IA, do jeito que um agente externo (Claude, OpenBot, Gemini…) o usa.
//   node tests/mcp.mjs [caminho do "Notepad Everywhere.exe"]
// Sem argumento usa release/win-unpacked. Tudo acontece em pastas temporárias.
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const { Client } = require(path.join(ROOT, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/index.js'))
const { StdioClientTransport } = require(path.join(ROOT, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/stdio.js'))
const YAML = require(path.join(ROOT, 'node_modules/yaml'))

const EXE = process.argv[2] || path.join(ROOT, 'release', 'win-unpacked', 'Notepad Everywhere.exe')
const SCRIPT = path.join(path.dirname(EXE), 'resources', 'app.asar', 'electron', 'vault', 'mcp-server.cjs')
if (!existsSync(EXE)) (console.error('exe não encontrado: ' + EXE), process.exit(2))
const work = mkdtempSync(path.join(tmpdir(), 'ne-mcp-'))
const vaultsRoot = path.join(work, 'Vaults')
const config = path.join(work, 'vaults.json')
const modelCache = path.join(tmpdir(), 'ne-test-models')
// exatamente o que a tela "Conectar IA" gera (mais a pasta raiz, para não criar nada em Documentos)
const ENV = { ELECTRON_RUN_AS_NODE: '1', NE_VAULTS_CONFIG: config, NE_MODEL_CACHE: modelCache, NE_VAULTS_ROOT: vaultsRoot, NE_MODEL_IDLE_MS: '2000' }

const results = []
let failed = 0
const check = (cond, msg) => {
  if (!cond) throw new Error(msg)
}
async function step(name, fn) {
  const t0 = Date.now()
  try {
    await fn()
    results.push(`  ✔ ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`)
  } catch (e) {
    failed++
    results.push(`  ✘ ${name}\n      ${String(e.message || e).split('\n')[0]}`)
  }
  console.log(results[results.length - 1])
}

async function connect(name = 'validador') {
  const t = new StdioClientTransport({ command: EXE, args: [SCRIPT], env: { ...process.env, ...ENV }, stderr: 'pipe' })
  const c = new Client({ name, version: '1.0.0' })
  await c.connect(t)
  const call = async (tool, args = {}) => {
    const r = await c.callTool({ name: tool, arguments: args })
    const text = r.content?.[0]?.text ?? ''
    if (r.isError) {
      const e = new Error(text)
      e.toolError = true
      throw e
    }
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  const fails = async (tool, args, re) => {
    try {
      await call(tool, args)
    } catch (e) {
      check(!re || re.test(e.message), `${tool}: erro inesperado: ${e.message.slice(0, 160)}`)
      return e.message
    }
    throw new Error(`${tool} deveria ter falhado com ${JSON.stringify(args).slice(0, 120)}`)
  }
  return { c, t, call, fails }
}
const vfile = (vault, rel) => path.join(vaultsRoot, vault, rel)
const read = (vault, rel) => readFileSync(vfile(vault, rel), 'utf8')

let A
await step('conectar pelo exe do app (modo Node) e listar as 18 ferramentas', async () => {
  const t0 = Date.now()
  A = await connect('validador')
  const ms = Date.now() - t0
  const tools = (await A.c.listTools()).tools.map((t) => t.name).sort()
  const want = ['changelog_read', 'graph_traverse', 'inbox_capture', 'inbox_dismiss', 'inbox_list', 'inbox_process', 'link_suggest', 'moc_update', 'note_archive', 'note_link', 'note_move', 'note_read', 'note_restore', 'note_search', 'note_versions', 'note_write', 'vault_context', 'vault_create', 'vault_health', 'vault_list', 'vault_use']
  check(JSON.stringify(tools) === JSON.stringify(want), 'ferramentas: ' + tools.join(','))
  check((A.c.getInstructions() || '').includes('vault_context'), 'instruções do servidor ausentes')
  for (const t of (await A.c.listTools()).tools) check(t.description && t.description.length > 20, 'ferramenta sem descrição: ' + t.name)
  console.log(`      (servidor respondeu em ${ms} ms)`)
})

await step('sem nenhum vault: erros claros, sem travar', async () => {
  const l = await A.call('vault_list')
  check(l.vaults.length === 0, 'deveria começar vazio')
  await A.fails('vault_context', {}, /Nenhum vault/)
  await A.fails('note_search', { query: 'x' }, /Nenhum vault/)
})

await step('criar dois vaults isolados com a estrutura completa', async () => {
  await A.call('vault_create', { name: 'Pessoal' })
  await A.call('vault_create', { name: 'Trabalho' })
  for (const v of ['Pessoal', 'Trabalho']) {
    for (const f of ['00-Inbox', '01-MOCs', '02-Notas', '03-Projetos', '04-Referencias', '99-Templates', '.ai']) check(existsSync(vfile(v, f)), `${v}: falta ${f}`)
    for (const f of ['.ai/rules.md', '.ai/config.json', '.ai/changelog.md', '.ai/index.json', '.ai/graph.json', '01-MOCs/home.md', '.gitignore']) check(existsSync(vfile(v, f)), `${v}: falta ${f}`)
    for (const t of ['atomic', 'moc', 'project', 'reference', 'inbox']) check(existsSync(vfile(v, `99-Templates/${t}.md`)), `${v}: falta modelo ${t}`)
  }
  await A.fails('vault_create', { name: 'pessoal' }, /Já existe/)
  const l = await A.call('vault_list')
  check(l.active === 'Pessoal' && l.vaults.length === 2, 'lista de vaults: ' + JSON.stringify(l))
})

await step('note_write: criar os 5 tipos, nas pastas certas, com frontmatter completo', async () => {
  const mk = (a) => A.call('note_write', { reason: 'validação', ...a })
  await mk({ title: 'Mitocôndria', summary: 'Organela que produz ATP pela respiração celular.', tags: ['Biologia', '#Organela'], body: '# Mitocôndria\n\nProduz energia para a célula.' })
  await mk({ title: 'ATP', summary: 'Molécula que guarda e transfere energia na célula.', tags: ['biologia'], body: 'Gerado na [[mitocondria]].' })
  await mk({ title: 'Biologia celular', type: 'moc', summary: 'Índice das notas sobre a célula.', covers: ['biologia'], body: '# Biologia celular\n' })
  await mk({ title: 'Projeto: revisar fisiologia', type: 'project', summary: 'Plano de revisão de fisiologia até a prova.', tags: ['estudo'] })
  await mk({ title: 'Livro Alberts', type: 'reference', summary: 'Resumo do livro Biologia Molecular da Célula.', tags: ['biologia', 'livro'] })
  await mk({ title: 'Ideia solta', type: 'inbox', summary: '', body: 'pensar em mapas mentais' })
  const expect = { '02-Notas/mitocondria.md': 'atomic', '02-Notas/atp.md': 'atomic', '01-MOCs/biologia-celular.md': 'moc', '03-Projetos/projeto-revisar-fisiologia.md': 'project', '04-Referencias/livro-alberts.md': 'reference', '00-Inbox/ideia-solta.md': 'inbox' }
  for (const [rel, type] of Object.entries(expect)) {
    const raw = read('Pessoal', rel)
    const m = /^---\n([\s\S]*?)\n---\n/.exec(raw)
    check(m, `${rel}: sem frontmatter no início do arquivo`)
    const fm = YAML.parse(m[1], { strict: true, uniqueKeys: true })
    for (const k of ['id', 'title', 'type', 'status', 'tags', 'summary', 'created', 'updated']) check(k in fm, `${rel}: falta ${k}`)
    check(fm.type === type, `${rel}: type ${fm.type}`)
    check(/^\d{12}$/.test(String(fm.id)) && typeof fm.id === 'string', `${rel}: id fora do padrão: ${fm.id}`)
    check(/^\d{4}-\d{2}-\d{2}$/.test(fm.created) && /^\d{4}-\d{2}-\d{2}$/.test(fm.updated), `${rel}: datas fora do padrão`)
    check(Array.isArray(fm.tags), `${rel}: tags não é lista`)
  }
  const tags = YAML.parse(/^---\n([\s\S]*?)\n---/.exec(read('Pessoal', '02-Notas/mitocondria.md'))[1]).tags
  check(JSON.stringify(tags) === '["biologia","organela"]', 'tags normalizadas: ' + JSON.stringify(tags))
  const ids = Object.keys(expect).map((rel) => YAML.parse(/^---\n([\s\S]*?)\n---/.exec(read('Pessoal', rel))[1]).id)
  check(new Set(ids).size === ids.length, 'ids repetidos: ' + ids.join(','))
})

await step('note_write: recusa o que quebra o padrão', async () => {
  await A.fails('note_write', { title: 'Sem resumo', body: 'x', reason: 'r' }, /summary/)
  await A.fails('note_write', { title: 'Mitocôndria', summary: 'duplicada', reason: 'r' }, /Já existe uma nota com esse título/)
  await A.fails('note_write', { title: 'X', summary: 's', type: 'bobagem', reason: 'r' })
  await A.fails('note_write', { title: 'X', summary: 's', reason: 'r', folder: '../../fora-do-vault' }, /fora do vault/)
  await A.fails('note_write', { title: 'X', summary: 's', reason: 'r', folder: 'C:/Windows' }, /fora do vault/)
  await A.fails('note_write', { note: 'nao-existe', mode: 'append', body: 'x', reason: 'r' }, /não encontrada/)
  await A.fails('note_write', { note: '99-Templates/atomic.md', mode: 'append', body: 'x', reason: 'r' })
  await A.fails('note_write', { title: 'X', summary: 's' }) // reason é obrigatório
  check(!existsSync(path.join(work, 'fora-do-vault')), 'algo foi gravado fora do vault')
})

await step('note_write: títulos com acentos, emoji, símbolos e muito longos', async () => {
  const r1 = await A.call('note_write', { title: 'Ação & Reação: "física" 🚀 / teste', summary: 'Teste de nome de arquivo.', reason: 'validação' })
  check(r1.path === '02-Notas/acao-reacao-fisica-teste.md', 'slug: ' + r1.path)
  const r2 = await A.call('note_write', { title: 'x'.repeat(300), summary: 'Título longo.', reason: 'validação' })
  check(path.basename(r2.path, '.md').length <= 80, 'nome de arquivo longo demais')
  const r3 = await A.call('note_write', { title: '???', summary: 'Só símbolos.', reason: 'validação' })
  check(r3.path === '02-Notas/nota.md', 'título só com símbolos: ' + r3.path)
  check(YAML.parse(/^---\n([\s\S]*?)\n---/.exec(read('Pessoal', r1.path))[1]).title === 'Ação & Reação: "física" 🚀 / teste', 'título original não preservado no frontmatter')
})

await step('note_read: por nome, título, [[link]], id e caminho; três níveis', async () => {
  const s = await A.call('note_read', { note: 'mitocondria' })
  check(s.title === 'Mitocôndria' && s.summary && !('body' in s), 'summary não deveria trazer o corpo')
  check(s.backlinks.includes('[[atp]]'), 'backlink de [[atp]] ausente')
  for (const ref of ['Mitocôndria', '[[mitocondria]]', s.id, '02-Notas/mitocondria.md', 'MITOCONDRIA', 'mitocondria.md']) check((await A.call('note_read', { note: ref })).path === '02-Notas/mitocondria.md', 'não achou por ' + ref)
  const o = await A.call('note_read', { note: 'mitocondria', mode: 'outline' })
  check(o.headings?.some((h) => h.text === 'Mitocôndria') && !('body' in o), 'outline')
  const f = await A.call('note_read', { note: 'mitocondria', mode: 'full' })
  check(f.body.includes('Produz energia') && f.frontmatter.type === 'atomic', 'full')
  await A.fails('note_read', { note: '../../../Windows/win.ini' }, /não encontrada/)
})

await step('note_write: append, replace e meta', async () => {
  await A.call('note_write', { note: 'atp', mode: 'append', body: '## Extra\n\nAcrescentado.', reason: 'teste append' })
  let f = await A.call('note_read', { note: 'atp', mode: 'full' })
  check(f.body.includes('Gerado na [[mitocondria]]') && f.body.includes('Acrescentado.'), 'append perdeu ou não acrescentou texto')
  await A.call('note_write', { note: 'atp', mode: 'meta', status: 'evergreen', tags: ['biologia', 'energia'], reason: 'teste meta' })
  f = await A.call('note_read', { note: 'atp', mode: 'full' })
  check(f.status === 'evergreen' && f.tags.includes('energia') && f.body.includes('Acrescentado.'), 'meta alterou o corpo ou não salvou')
  await A.call('note_write', { note: 'atp', mode: 'replace', body: 'Adenosina trifosfato. Vem da [[mitocondria]].', reason: 'teste replace' })
  f = await A.call('note_read', { note: 'atp', mode: 'full' })
  check(!f.body.includes('Acrescentado.') && f.body.includes('Adenosina') && f.summary.startsWith('Molécula'), 'replace')
  check(f.id === (await A.call('note_read', { note: 'atp' })).id, 'id mudou')
})

await step('note_link: Relacionadas, sem duplicar, motivos registrados', async () => {
  const r = await A.call('note_link', { from: 'mitocondria', to: 'livro-alberts', reason: 'fonte do conteúdo' })
  check(r.changed, 'não ligou')
  const again = await A.call('note_link', { from: 'Mitocôndria', to: '[[livro-alberts]]', reason: 'de novo' })
  check(!again.changed, 'duplicou a ligação')
  const raw = read('Pessoal', '02-Notas/mitocondria.md')
  check((raw.match(/\[\[livro-alberts\]\]/g) || []).length === 1 && /## Relacionadas\n\n- \[\[livro-alberts\]\] — fonte do conteúdo/.test(raw), 'seção Relacionadas: ' + raw.slice(-200))
  await A.call('note_link', { from: 'mitocondria', to: 'atp', reason: 'produz' })
  check(/## Relacionadas\n\n- \[\[livro-alberts\]\][^\n]*\n- \[\[atp\]\] — produz/.test(read('Pessoal', '02-Notas/mitocondria.md')), 'segunda ligação fora da seção')
  await A.fails('note_link', { from: 'atp', to: 'atp', reason: 'x' }, /ela mesma/)
  await A.fails('note_link', { from: 'atp', to: 'nada', reason: 'x' }, /não encontrada/)
})

await step('graph_traverse: 1 e 2 níveis, com o trecho de cada ligação', async () => {
  const g1 = await A.call('graph_traverse', { note: 'livro-alberts', depth: 1 })
  check(g1.nodes.some((n) => n.link === '[[mitocondria]]' && n.distance === 1), 'vizinho direto')
  const g2 = await A.call('graph_traverse', { note: 'livro-alberts', depth: 2 })
  check(g2.nodes.some((n) => n.link === '[[atp]]' && n.distance === 2 && n.via), '2º nível: ' + g2.nodes.map((n) => n.link + '@' + n.distance).join(' '))
  check(g2.edges.every((e) => typeof e.context === 'string'), 'arestas sem trecho')
  check(g2.nodes.every((n) => !('body' in n)), 'grafo não deve trazer corpo das notas')
  await A.fails('graph_traverse', { note: 'atp', depth: 5 })
})

await step('note_search: termos, significado, grafo, escopo e tipos', async () => {
  const s = await A.call('note_search', { query: 'de onde vem a energia das células?' })
  check(s.semantic === true, 'busca por significado não rodou: ' + s.semanticError)
  check(s.results.slice(0, 3).some((r) => r.link === '[[mitocondria]]'), 'mitocôndria fora do top 3: ' + s.results.map((r) => r.link).join(' '))
  check(s.results.every((r) => r.summary !== undefined && !('body' in r) && Array.isArray(r.why)), 'resultado com formato errado')
  const sem = await A.call('note_search', { query: 'usina energética celular', limit: 3 })
  check(sem.results.some((r) => r.link === '[[mitocondria]]' && r.why.includes('significado')), 'não achou pelo significado: ' + JSON.stringify(sem.results.map((r) => [r.link, r.why])))
  const f = await A.call('note_search', { query: 'célula', scope: 'folder', folder: '04-Referencias' })
  check(f.results.length && f.results.every((r) => r.path.startsWith('04-Referencias/')), 'escopo de pasta vazou')
  const n = await A.call('note_search', { query: 'célula', scope: 'note', note: 'livro-alberts' })
  const allowed = new Set((await A.call('graph_traverse', { note: 'livro-alberts', depth: 1 })).nodes.map((x) => x.path))
  check(n.results.length && n.results.every((r) => allowed.has(r.path)), 'escopo de nota vazou: ' + n.results.map((r) => r.path))
  const t = await A.call('note_search', { query: 'célula', types: ['moc'] })
  check(t.results.every((r) => r.type === 'moc'), 'filtro de tipo')
  const empty = await A.call('note_search', { query: 'xyzzy qwerty' })
  check(Array.isArray(empty.results), 'busca sem resultado')
})

await step('vaults isolados: nada vaza de um para o outro', async () => {
  await A.call('note_write', { vault: 'Trabalho', title: 'Reunião de orçamento', summary: 'Decisões do orçamento de 2027 da equipe.', tags: ['financeiro'], reason: 'validação' })
  const p = await A.call('note_search', { query: 'reunião orçamento 2027' })
  check(!p.results.some((r) => r.title.includes('orçamento')), 'nota do Trabalho apareceu no Pessoal')
  const w = await A.call('note_search', { vault: 'Trabalho', query: 'reunião orçamento' })
  check(w.results[0]?.title === 'Reunião de orçamento', 'não achou no próprio vault')
  await A.call('vault_use', { vault: 'Trabalho' })
  check((await A.call('vault_context')).vault === 'Trabalho', 'vault_use')
  await A.fails('note_read', { note: 'mitocondria' }, /não encontrada/)
  await A.call('vault_use', { vault: 'Pessoal' })
  await A.fails('vault_use', { vault: 'Inexistente' }, /não existe/)
})

await step('inbox: capturar, listar e processar (com link inexistente)', async () => {
  await A.call('inbox_capture', { text: 'Cloroplasto faz fotossíntese; comparar com mitocôndria', source: 'aula de terça' })
  const list = (await A.call('inbox_list')).items
  check(list.length === 2 && list.every((i) => typeof i.ageDays === 'number' && i.body), 'inbox_list: ' + list.length)
  const item = list.find((i) => i.title.startsWith('Cloroplasto'))
  const created = await A.call('inbox_process', { item: item.path, title: 'Cloroplasto', type: 'atomic', summary: 'Organela da fotossíntese nas plantas.', tags: ['biologia'], body: '# Cloroplasto\n\nFaz fotossíntese.', links: ['mitocondria', 'nao-existe'] })
  check(created.path === '02-Notas/cloroplasto.md', 'destino: ' + created.path)
  const after = (await A.call('inbox_list')).items
  check(after.length === 1, 'item processado continuou na inbox')
  const processed = readdirSync(vfile('Pessoal', '00-Inbox/_processados'))
  check(processed.length === 1, 'original não foi arquivado')
  check(/from_inbox:/.test(read('Pessoal', created.path)) && /\[\[mitocondria\]\]/.test(read('Pessoal', created.path)), 'nota processada sem origem ou sem link')
  await A.fails('inbox_process', { item: 'mitocondria', title: 'X', summary: 's', body: 'b' }, /não está na caixa de entrada/)
})

await step('note_move: renomear corrige [[links]] em todas as notas', async () => {
  const m = await A.call('note_move', { note: 'atp', slug: 'adenosina-trifosfato', reason: 'nome mais claro' })
  check(m.path === '02-Notas/adenosina-trifosfato.md' && !existsSync(vfile('Pessoal', '02-Notas/atp.md')), 'não renomeou')
  const mito = read('Pessoal', '02-Notas/mitocondria.md')
  check(mito.includes('[[adenosina-trifosfato]]') && !mito.includes('[[atp]]'), 'link na mitocôndria não foi corrigido')
  const h = await A.call('vault_health')
  check(h.issues.brokenLinks.every((b) => !b.targets.includes('atp')), 'sobrou link quebrado para atp')
  const mv = await A.call('note_move', { note: 'livro-alberts', folder: '04-Referencias/livros', reason: 'organizar' })
  check(mv.path === '04-Referencias/livros/livro-alberts.md', 'mover para subpasta: ' + mv.path)
  check((await A.call('note_read', { note: 'mitocondria' })).links.includes('[[livro-alberts]]'), 'link quebrou ao mover para subpasta')
  await A.fails('note_move', { note: 'mitocondria', folder: '../../fora', reason: 'x' }, /fora do vault/)
})

await step('MOCs automáticos e arquivamento', async () => {
  const moc = read('Pessoal', '01-MOCs/biologia-celular.md')
  for (const l of ['[[mitocondria]]', '[[adenosina-trifosfato]]', '[[cloroplasto]]']) check(moc.includes(l), 'MOC sem ' + l)
  check(!moc.includes('[[projeto-revisar-fisiologia]]'), 'MOC listou nota de outra tag')
  await A.call('note_archive', { note: 'cloroplasto', reason: 'teste de arquivamento' })
  check(/status: archived/.test(read('Pessoal', '02-Notas/cloroplasto.md')), 'não arquivou')
  check(!read('Pessoal', '01-MOCs/biologia-celular.md').includes('[[cloroplasto]]'), 'nota arquivada continuou no MOC')
  check(existsSync(vfile('Pessoal', '02-Notas/cloroplasto.md')), 'arquivar apagou o arquivo')
  const home = read('Pessoal', '01-MOCs/home.md')
  check(home.includes('[[biologia-celular]]') && home.includes('[[projeto-revisar-fisiologia]]') && home.includes('Caixa de entrada (1)'), 'home.md desatualizado')
  const up = await A.call('moc_update')
  check(Array.isArray(up.updated), 'moc_update')
  const idx = JSON.parse(read('Pessoal', '.ai/index.json'))
  check(idx.notes.some((n) => n.link === '[[mitocondria]]' && n.summary && Array.isArray(n.backlinks)), 'index.json')
  const g = JSON.parse(read('Pessoal', '.ai/graph.json'))
  check(g.nodes.length > 5 && g.edges.length > 3, 'graph.json')
})

await step('arquivos de fora: sem frontmatter, YAML quebrado, CRLF, BOM, nomes com espaço (Obsidian)', async () => {
  writeFileSync(vfile('Pessoal', '02-Notas/Minha Nota do Obsidian.md'), '# Minha Nota do Obsidian\r\n\r\nTexto com CRLF e link para [[Mitocôndria]] e [[nao existe]].\r\n')
  writeFileSync(vfile('Pessoal', '02-Notas/quebrada.md'), '---\ntitle: [sem fechar\ntype: atomic\n---\n\nYAML inválido.\n')
  writeFileSync(vfile('Pessoal', '02-Notas/com-bom.md'), '\uFEFF---\ntitle: Com BOM\ntype: atomic\nstatus: draft\nsummary: Arquivo salvo com BOM.\n---\n\nOi.\n')
  const r = await A.call('note_read', { note: 'Minha Nota do Obsidian' })
  check(r.links.includes('[[mitocondria]]') && r.brokenLinks.includes('nao existe'), 'resolução de links por título/nome com espaço: ' + JSON.stringify(r))
  const h = await A.call('vault_health')
  const fmIssues = h.issues.frontmatter.map((i) => i.path + ': ' + i.problems.join('/'))
  check(fmIssues.some((s) => s.includes('quebrada.md') && /YAML inválido/.test(s)), 'YAML quebrado não detectado: ' + fmIssues.join(' | '))
  check(fmIssues.some((s) => s.includes('Minha Nota do Obsidian.md') && /sem frontmatter/.test(s)), 'falta de frontmatter não detectada')
  check(h.issues.brokenLinks.some((b) => b.targets.includes('nao existe')), 'link quebrado não detectado')
  const bom = await A.call('note_read', { note: 'com-bom' })
  check(bom.title === 'Com BOM', 'arquivo com BOM: ' + bom.title)
  const s = await A.call('note_search', { query: 'CRLF' })
  check(s.results.some((x) => x.path.includes('Minha Nota')), 'arquivo externo fora da busca')
  // corrigir pelo agente: dar frontmatter a um arquivo que não tinha
  await A.call('note_write', { note: 'Minha Nota do Obsidian', mode: 'meta', summary: 'Nota criada no Obsidian, agora com frontmatter.', reason: 'padronizar' })
  const raw = read('Pessoal', '02-Notas/Minha Nota do Obsidian.md')
  check(raw.startsWith('---\n') && raw.includes('[[Mitocôndria]]') && raw.includes('Texto com CRLF'), 'padronizar perdeu conteúdo')
})

await step('link_suggest e vault_health completos', async () => {
  const sug = await A.call('link_suggest', { note: 'projeto-revisar-fisiologia' })
  check(Array.isArray(sug), 'link_suggest')
  const sug2 = await A.call('link_suggest', { note: 'Minha Nota do Obsidian' })
  check(Array.isArray(sug2), 'link_suggest em nota sem frontmatter original')
  const h = await A.call('vault_health')
  for (const k of ['frontmatter', 'brokenLinks', 'orphans', 'notInAnyMoc', 'duplicates', 'similar', 'stale', 'staleInbox']) check(Array.isArray(h.issues[k]), 'grupo ausente: ' + k)
  check(h.issues.orphans.some((o) => o.path.endsWith('acao-reacao-fisica-teste.md')), 'órfã não detectada')
  check(h.semantic === true, 'saúde sem comparação por significado')
})

await step('changelog: toda escrita registrada com o nome do agente e o motivo', async () => {
  const log = await A.call('changelog_read', { limit: 200 })
  check(log.some((l) => /agente:validador · criou \(atomic\) \[\[mitocondria\]\] — validação/.test(l)), 'criação sem registro')
  check(log.some((l) => /agente:validador · ligou \[\[mitocondria\]\] — → \[\[livro-alberts\]\]: fonte do conteúdo/.test(l)), 'ligação sem registro')
  check(log.some((l) => /agente:validador · moveu \[\[adenosina-trifosfato\]\]/.test(l)), 'mover sem registro')
  check(log.some((l) => /agente:validador · atualizou os metadados de \[\[cloroplasto\]\] — teste de arquivamento/.test(l)), 'arquivar sem registro')
})

await A.c.close()

await step('protocolo limpo: a saída do servidor só tem mensagens MCP, mesmo carregando o modelo', async () => {
  const p = spawn(EXE, [SCRIPT], { env: { ...process.env, ...ENV }, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  p.stdout.on('data', (d) => (out += d))
  let err = ''
  p.stderr.on('data', (d) => (err += d))
  const send = (m) => p.stdin.write(JSON.stringify(m) + '\n')
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bruto', version: '1' } } })
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'note_search', arguments: { query: 'energia da célula' } } })
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'vault_health', arguments: {} } })
  const t0 = Date.now()
  // as respostas podem chegar fora de ordem: espera as duas
  while (!(/"id":2[,}]/.test(out) && /"id":3[,}]/.test(out)) && Date.now() - t0 < 120000) await new Promise((r) => setTimeout(r, 200))
  p.kill()
  const lines = out.split('\n').filter((l) => l.trim())
  check(lines.length >= 3, 'respostas faltando: ' + lines.length + ' | ' + out.slice(0, 300) + ' | stderr: ' + err.slice(0, 300))
  for (const l of lines) {
    let j
    try {
      j = JSON.parse(l)
    } catch {
      throw new Error('linha que não é JSON na saída: ' + l.slice(0, 120))
    }
    check(j.jsonrpc === '2.0', 'mensagem fora do JSON-RPC')
  }
  check(lines.some((l) => /semantic.{0,6}: *true/.test(l)), 'busca semântica não rodou nesse teste: ' + lines.map((l) => (l.match(/semantic[^,]{0,40}/g) || []).join(' ')).join(' | ') + ' | stderr: ' + err.slice(0, 200))
})

await step('5 agentes ao mesmo tempo escrevendo no mesmo vault (como o OpenBot faz)', async () => {
  const agents = await Promise.all([1, 2, 3, 4, 5].map((i) => connect('agente' + i)))
  const before = (await agents[0].call('vault_context')).stats.notes
  const errors = []
  await Promise.all(
    agents.map(async (ag, i) => {
      for (let k = 0; k < 8; k++) {
        try {
          await ag.call('note_write', { title: `Concorrência ${i + 1}-${k + 1}`, summary: `Nota ${k + 1} do agente ${i + 1}.`, tags: ['concorrencia'], body: `Liga em [[mitocondria]].`, reason: 'teste de concorrência' })
          if (k % 3 === 0) await ag.call('note_link', { from: `Concorrência ${i + 1}-${k + 1}`, to: 'adenosina-trifosfato', reason: 'teste' })
          if (k % 4 === 0) await ag.call('note_search', { query: 'concorrência', limit: 3 })
        } catch (e) {
          errors.push(`agente${i + 1}: ${e.message.slice(0, 150)}`)
        }
      }
    }),
  )
  check(!errors.length, `${errors.length} erro(s): ${errors[0]}`)
  const files = readdirSync(vfile('Pessoal', '02-Notas')).filter((f) => f.startsWith('concorrencia-'))
  check(files.length === 40, 'notas criadas: ' + files.length + ' de 40')
  const ids = files.map((f) => YAML.parse(/^---\n([\s\S]*?)\n---/.exec(read('Pessoal', '02-Notas/' + f))[1]).id)
  check(new Set(ids).size === 40, 'ids repetidos sob concorrência: ' + (40 - new Set(ids).size))
  JSON.parse(read('Pessoal', '.ai/index.json'))
  JSON.parse(read('Pessoal', '.ai/graph.json'))
  const log = read('Pessoal', '.ai/changelog.md')
  check((log.match(/teste de concorrência/g) || []).length === 40, 'changelog perdeu linhas: ' + (log.match(/teste de concorrência/g) || []).length)
  check((read('Pessoal', '01-MOCs/home.md').match(/auto:begin/g) || []).length === 1, 'seção automática duplicada no home.md')
  const after = (await agents[0].call('vault_context')).stats.notes
  check(after === before + 40, `vault_context: ${before} → ${after}`)
  // memória de cada servidor (Windows): o processo tem o PID do transporte
  const pids = agents.map((a) => a.t.pid).filter(Boolean)
  if (pids.length) {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pids.join(',')} | ForEach-Object { [math]::Round($_.WorkingSet64/1MB) }) -join ','`]).toString().trim()
    console.log(`      (memória dos 5 servidores depois de buscar, MB: ${out})`)
  }
  await Promise.all(agents.map((a) => a.c.close()))
})

await step('memória: o modelo é liberado quando o servidor fica parado', async () => {
  const ag = await connect('memoria')
  // memória do servidor + do processo do modelo (filho dele)
  const mem = () => Number(execFileSync('powershell', ['-NoProfile', '-Command', `$ids = @(${ag.t.pid}) + @(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${ag.t.pid}' | ForEach-Object { $_.ProcessId }); [math]::Round((Get-Process -Id $ids | Measure-Object WorkingSet64 -Sum).Sum/1MB)`]).toString().trim())
  const idle0 = mem()
  await ag.call('note_search', { query: 'energia da célula' })
  const loaded = mem()
  await new Promise((r) => setTimeout(r, 4000)) // NE_MODEL_IDLE_MS=2000 neste teste
  const released = mem()
  console.log(`      (sem modelo: ${idle0} MB · com modelo: ${loaded} MB · depois de parado: ${released} MB)`)
  check(released < loaded - 150, `o modelo não foi liberado: ${loaded} → ${released} MB`)
  const again = await ag.call('note_search', { query: 'energia da célula' })
  check(again.semantic === true, 'a busca por significado não voltou depois de liberar o modelo')
  await ag.c.close()
})

await step('arquivos finais abrem no Obsidian: YAML válido e todo [[link]] gerado aponta para um arquivo', async () => {
  const all = []
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory() && !e.name.startsWith('.')) walk(p)
      else if (e.name.endsWith('.md')) all.push(p)
    }
  }
  walk(path.join(vaultsRoot, 'Pessoal'))
  const names = new Set(all.map((f) => path.basename(f, '.md').toLowerCase()))
  let checked = 0
  for (const f of all) {
    if (/quebrada\.md$|99-Templates/.test(f)) continue
    // AGENTS.md / CLAUDE.md / GEMINI.md na raiz são instruções para agentes, não notas (o app não os trata como notas)
    if (/[\\/](AGENTS|CLAUDE|GEMINI)\.md$/.test(f)) continue
    const raw = readFileSync(f, 'utf8').replace(/^\uFEFF/, '')
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
    check(m, 'sem frontmatter: ' + f)
    YAML.parse(m[1], { strict: true, uniqueKeys: true })
    checked++
    if (/Minha Nota|com-bom/.test(f)) continue
    for (const l of raw.matchAll(/\[\[([^\]|#]+)/g)) check(names.has(l[1].toLowerCase()), `link gerado sem arquivo: [[${l[1]}]] em ${path.basename(f)}`)
  }
  check(checked > 50, 'poucos arquivos verificados: ' + checked)
})

console.log(`\n${results.length - failed} passaram, ${failed} falharam.`)
try {
  rmSync(work, { recursive: true, force: true })
} catch {}
process.exit(failed ? 1 : 0)
