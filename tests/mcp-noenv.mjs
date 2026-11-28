// O servidor MCP precisa funcionar mesmo quando o agente não repassa as variáveis de ambiente
// (ELECTRON_RUN_AS_NODE etc.) — e com o app aberto ao mesmo tempo.
// Uso: node tests/mcp-noenv.mjs [caminho do .exe]
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const { Client } = require(path.join(ROOT, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/index.js'))
const { StdioClientTransport } = require(path.join(ROOT, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/stdio.js'))
const EXE = process.argv[2] || path.join(ROOT, 'release', 'win-unpacked', 'Notepad Everywhere.exe')
const SCRIPT = path.join(path.dirname(EXE), 'resources', 'app.asar', 'electron', 'vault', 'mcp-server.cjs')
const tmp = mkdtempSync(path.join(tmpdir(), 'ne-noenv-'))
let pass = 0, failed = 0
async function step(name, fn) {
  const t = Date.now()
  try {
    await fn()
    pass++
    console.log(`  ✔ ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`)
  } catch (e) {
    failed++
    console.log(`  ✘ ${name} — ${String(e.message || e).split('\n')[0]}`)
  }
}
// ambiente "limpo", como o de um agente que não repassa nada: sem ELECTRON_RUN_AS_NODE
const base = { ...process.env }
delete base.ELECTRON_RUN_AS_NODE
for (const k of Object.keys(base)) if (k.startsWith('NE_')) delete base[k]
// os vaults deste teste ficam numa pasta temporária (APPDATA falso: o app e o servidor leem a lista de vaults de lá)
const appData = path.join(tmp, 'AppData')
const env = { ...base, APPDATA: appData, NE_VAULTS_ROOT: path.join(tmp, 'Vaults') }
async function talk(label) {
  const t = new StdioClientTransport({ command: EXE, args: [SCRIPT], env, stderr: 'pipe' })
  let err = ''
  t.stderr?.on('data', (d) => (err += d))
  const c = new Client({ name: 'agente-sem-env', version: '1' })
  const timer = setTimeout(() => t.close(), 30000)
  try {
    await c.connect(t)
    const tools = (await c.listTools()).tools.map((x) => x.name)
    if (!tools.includes('vault_context')) throw new Error('ferramentas: ' + tools.join(','))
    const r = await c.callTool({ name: 'vault_create', arguments: { name: label } })
    if (r.isError) throw new Error(r.content[0].text)
    const w = await c.callTool({ name: 'note_write', arguments: { vault: label, title: 'Teste sem env', summary: 'Criada por um agente que não repassa variáveis.', body: 'ok', reason: 'teste' } })
    if (w.isError) throw new Error(w.content[0].text)
  } catch (e) {
    throw new Error(e.message + (err ? ' | stderr: ' + err.slice(-300) : ''))
  } finally {
    clearTimeout(timer)
    await c.close().catch(() => {})
  }
}
console.log('Servidor MCP sem as variáveis de ambiente')
await step('com o app fechado', () => talk('SemEnvFechado'))
const app = spawn(EXE, [`--user-data-dir=${path.join(tmp, 'perfil')}`], { env: { ...env }, stdio: 'ignore' })
await new Promise((r) => setTimeout(r, 6000))
await step('com o app aberto ao mesmo tempo', () => talk('SemEnvAberto'))
await step('dois agentes ao mesmo tempo', () => Promise.all([talk('SemEnvA'), talk('SemEnvB')]))
await step('o app aberto continua vivo depois', async () => {
  if (app.exitCode !== null) throw new Error('o app fechou (código ' + app.exitCode + ')')
})
app.kill()
await new Promise((r) => setTimeout(r, 800))
rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} passaram, ${failed} falharam.`)
process.exit(failed ? 1 : 0)
