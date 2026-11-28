// Servidor MCP dos Vaults de IA: expõe as ferramentas (ler, escrever, ligar, buscar, percorrer o grafo…)
// para agentes como Claude Desktop e Claude Code. Fala por stdio.
//
// Execução:
//   node electron/vault/mcp-server.cjs
//   ou, no app instalado:  ELECTRON_RUN_AS_NODE=1 "Notepad Everywhere.exe" <resources>/app.asar/electron/vault/mcp-server.cjs
// Variáveis: NE_VAULTS_CONFIG (lista de vaults), NE_MODEL_CACHE (modelo de embeddings), NE_AGENT (nome no histórico)
'use strict'
const path = require('node:path')
const os = require('node:os')
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js')
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js')
const { z } = require('zod')
const { VaultRegistry, TYPES, STATUSES } = require('./core.cjs')

// mesmos caminhos padrão do app (pasta de dados do usuário do Electron)
const appData = process.env.APPDATA || path.join(os.homedir(), '.config')
const userData = path.join(appData, 'notepad-everywhere')
const registry = new VaultRegistry(process.env.NE_VAULTS_CONFIG || path.join(userData, 'vaults.json'), {
  modelCache: process.env.NE_MODEL_CACHE || path.join(userData, 'models'),
  defaultRoot: process.env.NE_VAULTS_ROOT || path.join(os.homedir(), 'Documents', 'Notepad Everywhere Vaults'),
})

const INSTRUCTIONS = `Segundo cérebro em vaults Markdown (formato Obsidian). Fluxo recomendado, para economizar contexto:
1. vault_context: regras do vault, MOCs com resumos, projetos e tags. Comece sempre por aqui.
2. note_search (busca híbrida: termos + significado + grafo) e graph_traverse: devolvem só RESUMOS.
3. note_read com mode "summary" ou "outline"; use "full" só quando o resumo não bastar.
4. Ao escrever: note_write exige summary de 1–2 frases densas; ligue a nota nova a outras (note_link) e use tags cobertas por algum MOC.
5. Inbox: inbox_list (paginada) → inbox_process (cria a nota estruturada e arquiva o original) ou inbox_dismiss (o que não vale nota). Numa conversa importada, extraia só decisões, ideias e referências; várias notas atômicas de uma conversa são normais (crie com note_write e use inbox_process na principal ou inbox_dismiss depois).
6. Manutenção: vault_health (órfãs, links quebrados, duplicatas, desatualizadas) e link_suggest.
O DONO do vault deixa instruções para você em dois lugares, e elas têm prioridade sobre as regras: (a) "ownerInstructions" em vault_context (o AGENTS.md do vault); (b) blocos "> [!nota-para-ia]" dentro das notas, que chegam no campo "notesForAI" de cada nota. Leia e siga. Não crie, não altere e não apague blocos [!nota-para-ia]: o sistema remove os que você escrever e preserva os do dono.
Sempre informe "reason\" ao alterar algo (vai para o histórico) e cite as notas usadas nas respostas com [[wikilinks]].
Vários vaults são isolados: use o parâmetro "vault" ou vault_use; nunca misture conteúdo entre eles.`

let agentName = process.env.NE_AGENT || null
const actor = () => `agente:${agentName || server.server.getClientVersion?.()?.name || 'ia'}`
let sessionVault = null
const V = (name) => registry.get(name || sessionVault || undefined)

const ok = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 1) }] })
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: 'Erro: ' + (e && e.message ? e.message : String(e)) }] })
const tool = (name, description, shape, fn) =>
  server.registerTool(name, { description, inputSchema: shape }, async (args) => {
    try {
      return ok(await fn(args || {}))
    } catch (e) {
      return fail(e)
    }
  })

const server = new McpServer({ name: 'notepad-everywhere-vaults', version: '1.0.0' }, { instructions: INSTRUCTIONS })

const vaultArg = z.string().optional().describe('Nome do vault. Se omitido, usa o vault ativo.')
const scopeArgs = {
  scope: z.enum(['vault', 'folder', 'note']).optional().describe('Onde procurar: o vault inteiro (padrão), uma pasta, ou uma nota + as notas ligadas a ela.'),
  folder: z.string().optional().describe('Para scope=folder, ex.: "03-Projetos" ou "02-Notas/biologia".'),
  note: z.string().optional().describe('Para scope=note: nome, caminho ou título da nota.'),
}
const scopeOf = (a) => (a.scope === 'folder' ? { kind: 'folder', folder: a.folder } : a.scope === 'note' ? { kind: 'note', note: a.note } : { kind: 'vault' })
const brief = (n) => ({ link: `[[${n.slug}]]`, path: n.path, title: n.title, type: n.type, status: n.status, summary: n.summary })

/* ---------- vaults ---------- */
tool('vault_list', 'Lista os vaults cadastrados e qual está ativo.', {}, () => ({ ...registry.list(), sessionVault }))
tool('vault_use', 'Troca o vault ativo nesta conversa (não altera o do app).', { vault: z.string() }, ({ vault }) => {
  sessionVault = V(vault).name
  return `Vault ativo nesta conversa: ${sessionVault}`
})
tool('vault_create', 'Cria um vault novo com a estrutura padrão (00-Inbox, 01-MOCs, 02-Notas, 03-Projetos, 04-Referencias, 99-Templates, .ai).', { name: z.string() }, ({ name }) => {
  const v = registry.create(name)
  return { created: v.name, path: v.root }
})
tool('vault_context', 'PONTO DE PARTIDA. Regras do vault, MOCs com resumos, projetos ativos, tags mais usadas e números. Leia antes de buscar ou escrever.', { vault: vaultArg }, ({ vault }) => V(vault).context())

/* ---------- leitura e busca ---------- */
tool(
  'note_search',
  'Busca híbrida (termos + significado por embeddings locais + vizinhança no grafo). Devolve resumos ranqueados com o motivo de cada resultado — não o texto inteiro.',
  { query: z.string(), limit: z.number().int().min(1).max(30).optional(), types: z.array(z.enum(TYPES)).optional(), vault: vaultArg, ...scopeArgs },
  ({ query, limit, types, vault, ...s }) => V(vault).search(query, { limit: limit || 8, types, scope: scopeOf(s) }),
)
tool(
  'note_read',
  'Lê uma nota. mode "summary" (metadados, resumo, links — padrão), "outline" (+ títulos das seções) ou "full" (+ texto completo).',
  { note: z.string().describe('Nome do arquivo, [[link]], caminho, título ou id.'), mode: z.enum(['summary', 'outline', 'full']).optional(), vault: vaultArg },
  ({ note, mode, vault }) => V(vault).read(note, mode || 'summary'),
)
tool(
  'graph_traverse',
  'Percorre o grafo a partir de uma nota (links e backlinks), até 2 níveis. Devolve resumos das notas e as ligações com o trecho em que aparecem.',
  { note: z.string(), depth: z.number().int().min(1).max(2).optional(), vault: vaultArg },
  ({ note, depth, vault }) => V(vault).traverse(note, depth || 1),
)
tool('link_suggest', 'Sugere ligações para uma nota: menções sem link e notas de assunto parecido ainda não ligadas.', { note: z.string(), limit: z.number().int().optional(), vault: vaultArg }, ({ note, limit, vault }) => V(vault).suggestLinks(note, { limit: limit || 8 }))

/* ---------- escrita ---------- */
tool(
  'note_write',
  'Cria ou altera uma nota no padrão do vault (frontmatter completo, pasta pelo tipo, id único, MOCs atualizados, histórico registrado). Para criar, omita "note". Para alterar, informe "note" e mode replace/append/meta.',
  {
    note: z.string().optional().describe('Nota existente a alterar. Omita para criar uma nova.'),
    mode: z.enum(['create', 'replace', 'append', 'meta']).optional().describe('replace troca o corpo; append acrescenta ao fim; meta só muda o frontmatter.'),
    title: z.string().optional(),
    type: z.enum(TYPES).optional().describe('atomic (uma ideia), moc (índice), project, reference ou inbox.'),
    status: z.enum(STATUSES).optional(),
    tags: z.array(z.string()).optional(),
    summary: z.string().optional().describe('1–2 frases densas: do que trata e o que conclui. Obrigatório (exceto inbox).'),
    body: z.string().optional().describe('Markdown do corpo, sem frontmatter. Use [[links]] para outras notas.'),
    covers: z.array(z.string()).optional().describe('Só para MOC: tags que ele indexa.'),
    folder: z.string().optional().describe('Subpasta opcional (padrão: a pasta do tipo).'),
    reason: z.string().describe('Por que esta alteração foi feita (vai para o histórico).'),
    vault: vaultArg,
  },
  ({ vault, reason, ...input }) => brief(V(vault).writeNote(input, { actor: actor(), reason })),
)
tool(
  'note_link',
  'Liga duas notas: acrescenta [[destino]] na seção "Relacionadas" da origem, com o motivo. Não duplica.',
  { from: z.string(), to: z.string(), reason: z.string(), vault: vaultArg },
  ({ from, to, reason, vault }) => V(vault).link(from, to, { actor: actor(), reason }),
)
tool(
  'note_move',
  'Move ou renomeia uma nota e corrige todos os [[links]] que apontavam para ela.',
  { note: z.string(), folder: z.string().optional(), slug: z.string().optional().describe('Novo nome de arquivo (sem .md).'), reason: z.string(), vault: vaultArg },
  ({ note, folder, slug, reason, vault }) => brief(V(vault).move(note, { folder, slug, actor: actor(), reason })),
)
tool('note_archive', 'Arquiva uma nota (status: archived). Notas nunca são apagadas.', { note: z.string(), reason: z.string(), vault: vaultArg }, ({ note, reason, vault }) =>
  brief(V(vault).archive(note, { actor: actor(), reason })),
)

tool('note_versions', 'Versões anteriores de uma nota (guardadas antes de cada alteração), da mais recente para a mais antiga: id, data e quem fez a alteração que substituiu aquela versão. Com "version", devolve o texto daquela versão.', { note: z.string(), version: z.string().optional(), vault: vaultArg }, ({ note, version, vault }) =>
  version ? { note, version, content: V(vault).readVersion(note, version) } : V(vault).versions(note).slice(0, 40),
)
tool('note_restore', 'Volta uma nota para uma versão anterior (use para desfazer um erro seu). A versão atual também é guardada, então nada se perde.', { note: z.string(), version: z.string(), reason: z.string(), vault: vaultArg }, ({ note, version, reason, vault }) =>
  V(vault).restoreVersion(note, version, { actor: actor(), reason }),
)

/* ---------- inbox ---------- */
tool('inbox_capture', 'Captura rápida: joga um texto bruto (ideia, link, trecho de conversa) na 00-Inbox.', { text: z.string(), title: z.string().optional(), source: z.string().optional(), vault: vaultArg }, ({ text, title, source, vault }) =>
  brief(V(vault).capture(text, { title, source, actor: actor() })),
)
tool(
  'inbox_list',
  'Lista os itens da 00-Inbox ainda não processados (mais antigos primeiro), com o começo do texto e a idade em dias. Devolve { total, offset, items }: com muitos itens (ex.: conversas importadas), avance com offset.',
  { offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(50).optional().describe('Padrão 20.'), folder: z.string().optional().describe('Ex.: "00-Inbox/claude" para só as conversas importadas do Claude.'), vault: vaultArg },
  ({ offset, limit, folder, vault }) => V(vault).inbox({ offset: offset || 0, limit: limit || 20, bodyChars: 2500, folder }),
)
tool(
  'inbox_dismiss',
  'Descarta itens da inbox que não valem uma nota (conversa trivial, repetida, sem conteúdo útil): vão para 00-Inbox/_processados sem criar nota. Aceita vários de uma vez.',
  { items: z.array(z.string()).min(1).max(200), reason: z.string(), vault: vaultArg },
  ({ items, reason, vault }) => V(vault).dismissInbox(items, { actor: actor(), reason }),
)
tool(
  'inbox_process',
  'Transforma um item da inbox em nota estruturada (você escreve título, resumo, tags e corpo), liga às notas indicadas e move o original para 00-Inbox/_processados.',
  {
    item: z.string().describe('Item da inbox (nome ou caminho).'),
    title: z.string(),
    type: z.enum(['atomic', 'project', 'reference', 'moc']).optional(),
    summary: z.string(),
    tags: z.array(z.string()).optional(),
    body: z.string(),
    links: z.array(z.string()).optional().describe('Notas existentes a ligar.'),
    reason: z.string().optional(),
    vault: vaultArg,
  },
  ({ item, vault, reason, ...note }) => brief(V(vault).processInbox(item, note, { actor: actor(), reason })),
)

/* ---------- manutenção ---------- */
tool('vault_health', 'Diagnóstico: frontmatter incompleto, links quebrados, órfãs, notas fora de MOCs, títulos duplicados, conteúdos muito parecidos (possível duplicata ou contradição), projetos parados e inbox antiga.', { vault: vaultArg }, ({ vault }) =>
  V(vault).health(),
)
tool('moc_update', 'Recria as seções automáticas dos MOCs (notas por tag) e o índice da IA (.ai/index.json, .ai/graph.json).', { vault: vaultArg }, ({ vault }) => ({ updated: V(vault).updateMocs({ actor: actor(), reason: 'pedido do agente' }) }))
tool('changelog_read', 'Últimas alterações registradas no vault (quem, o quê, quando, por quê).', { limit: z.number().int().optional(), vault: vaultArg }, ({ limit, vault }) => V(vault).changelog(limit || 30))

server.connect(new StdioServerTransport()).catch((e) => {
  process.stderr.write('Falha ao iniciar o servidor MCP: ' + e.message + '\n')
  process.exit(1)
})
