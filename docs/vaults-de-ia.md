# Vaults de IA — segundo cérebro em Markdown

Vaults de notas em Markdown puro, no formato do Obsidian, organizados para serem lidos e escritos por humanos **e** por agentes de IA. Convivem com as anotações normais do Notepad Everywhere (que continuam no banco interno do app); os vaults ficam em pastas no disco.

- **Para você:** a tela "Vaults de IA" do app (botão com o robô na barra lateral, ou Mais opções → Vaults de IA). Os mesmos arquivos abrem no Obsidian.
- **Para a IA:** um servidor MCP embutido no app, que o Claude Desktop, o Claude Code ou qualquer agente compatível usa para ler, buscar, escrever e ligar notas.

## 1. Arquitetura

```
Notepad Everywhere (Electron)
├── tela "Vaults de IA" (React) ──IPC──┐
│                                      ▼
│                            electron/vault/core.cjs   ← toda a lógica (Node puro)
│                                      ▲
└── servidor MCP (stdio) ──────────────┘   electron/vault/mcp-server.cjs
         ▲
         └── Claude Desktop / Claude Code / outro agente MCP
```

- `core.cjs` não depende do Electron: o app e o servidor MCP usam o mesmo código e os mesmos arquivos.
- Lista de vaults: `%APPDATA%\notepad-everywhere\vaults.json` (nome → pasta, e qual está ativo). Cada vault é isolado; nada cruza de um para outro.
- Pasta padrão para vaults novos: `Documentos\Notepad Everywhere Vaults\<Nome>`. Qualquer pasta (inclusive um vault do Obsidian já existente) pode ser cadastrada.
- O app observa a pasta do vault aberto: mudanças feitas pelo agente, pelo Obsidian ou pelo Git aparecem sozinhas.

### Estrutura de cada vault

| Pasta | Conteúdo |
| --- | --- |
| `00-Inbox/` | Captura rápida. Itens processados vão para `00-Inbox/_processados/` (nada é apagado). |
| `01-MOCs/` | Maps of Content. `home.md` é o ponto de partida. |
| `02-Notas/` | Notas atômicas (uma ideia por nota). |
| `03-Projetos/` | Contexto ativo, metas, decisões e histórico. |
| `04-Referencias/` | Resumos de livros, artigos, documentação, transcrições. |
| `99-Templates/` | Modelos por tipo (`atomic`, `moc`, `project`, `reference`, `inbox`). |
| `.ai/rules.md` | Regras de leitura e escrita para IAs (editável por vault). |
| `.ai/index.json` | Índice de resumos: id, título, tipo, tags, summary, links e backlinks de cada nota. |
| `.ai/graph.json` | Mapa do grafo (nós e arestas). |
| `.ai/changelog.md` | Histórico de alterações: data · quem · ação · nota — motivo. |
| `.ai/embeddings.json` | Vetores da busca semântica (derivado, fora do Git). |
| `.ai/versions/` | Versões anteriores de cada nota (as 40 mais recentes), guardadas antes de cada alteração. |
| `AGENTS.md` (+ `CLAUDE.md`, `GEMINI.md`) | Instruções para agentes que abrem a pasta direto. A seção "Instruções do dono" é sua; o resto o app mantém. |

## 2. Padrão de nota

```yaml
---
id: "202611271403"            # YYYYMMDDHHmm, único no vault
title: Mitocôndria
type: atomic                  # atomic | moc | project | reference | inbox
status: draft                 # draft | evergreen | archived
tags: [biologia, organela]
summary: Organela que produz ATP pela respiração celular.   # obrigatório, exceto inbox
created: 2026-11-27
updated: 2026-11-27
---
```

- Arquivo: título em minúsculas sem acentos e com hífens (`mitocondria.md`); o título humano fica no frontmatter.
- Links: `[[nome-do-arquivo]]`, `[[nome|apelido]]`, `[[nome#seção]]`. Resolvidos como no Obsidian: nome do arquivo, caminho, título ou `aliases`.
- MOCs têm `covers: [tags]` e uma seção automática entre `<!-- auto:begin … -->` e `<!-- auto:end -->`, recriada a cada alteração no vault com as notas dessas tags e seus resumos. `home.md` lista MOCs, projetos ativos, inbox e notas recentes.
- O sistema recusa: nota sem `summary`, tipo ou status inválido, e título igual ao de outra nota.

### Notas para a IA (suas instruções)

- **Dentro de uma nota:** aba **Para a IA** → escreva e clique em *Adicionar nota para a IA*. Fica no próprio `.md`, num callout que o Obsidian também mostra:

  ```md
  > [!nota-para-ia] 2026-11-28
  > Esta é a nota oficial sobre o assunto; não mude o título.
  ```

  A IA recebe esses blocos no campo `notesForAI` sempre que busca, lê ou percorre a nota. Eles ficam fora da busca e dos embeddings. Um agente **não consegue** criar, alterar nem apagar esses blocos: o sistema remove os que ele escrever e devolve os seus intactos.
- **Para o vault inteiro:** botão **Instruções para a IA** (ícone de pergaminho) → texto livre, como "estas tags são a mesma coisa", "não mexa em tal pasta" ou "ao resumir conversas, guarde só decisões". Fica no `AGENTS.md` e chega ao agente em `vault_context.ownerInstructions`, com prioridade sobre as regras padrão.
- Conversas importadas não conseguem se passar por instrução sua: `[!` é neutralizado na importação.

## 3. Recuperação de contexto (economia de tokens)

1. **Divulgação progressiva.** `vault_context` entrega regras, MOCs e projetos com resumos. `note_search` e `graph_traverse` devolvem só resumos. `note_read` tem três níveis: `summary`, `outline` (títulos das seções) e `full`.
2. **Busca híbrida** (`note_search`):
   - *lexical*: BM25 sobre título (peso 3), tags (2), resumo (2) e texto;
   - *semântica*: embeddings locais com o modelo `Xenova/multilingual-e5-small` (multilíngue, ~130 MB, baixado uma vez para `%APPDATA%\notepad-everywhere\models`; roda no computador, sem enviar nada para fora);
   - *grafo*: notas ligadas aos 3 melhores resultados ganham bônus proporcional, sem deixar índices (MOCs) inflarem o vault todo.
   - Cada resultado diz por que apareceu (`termos`, `significado`, `ligada a [[x]]`). Sem o modelo (ex.: offline na 1ª vez), a busca segue só com termos e grafo e avisa.
3. **Escopo:** vault inteiro, uma pasta, ou uma nota + as notas ligadas a ela.
4. A seção automática dos MOCs é ignorada na busca e nos embeddings, para não repetir os resumos de outras notas.
5. **Notas longas** (como conversas importadas) viram até 8 trechos na busca por significado: o começo e até 7 trechos espalhados pelo resto. Vale o trecho mais parecido com a pergunta, então o que foi dito no fim também é achado. Na primeira indexação de muitas notas, o app mostra uma barra de progresso.

## 4. Ferramentas para a IA (servidor MCP)

| Ferramenta | O que faz |
| --- | --- |
| `vault_list` / `vault_use` / `vault_create` | Lista, escolhe (só na conversa) e cria vaults. |
| `vault_context` | Ponto de partida: regras, MOCs, projetos, tags, números. |
| `note_search` | Busca híbrida com escopo; devolve resumos ranqueados e o motivo. |
| `note_read` | Lê uma nota em `summary`, `outline` ou `full`, com links, backlinks e links quebrados. |
| `graph_traverse` | Vizinhança até 2 níveis, com o trecho em que cada link aparece. |
| `note_write` | Cria ou altera (`replace`, `append`, `meta`) respeitando o padrão. Exige `reason`. |
| `note_link` | Acrescenta `[[destino]]` na seção "Relacionadas" da origem, sem duplicar. |
| `note_move` | Move/renomeia e corrige todos os links que apontavam para a nota. |
| `note_archive` | Marca `status: archived` (notas nunca são apagadas). |
| `inbox_capture` / `inbox_list` / `inbox_process` | Captura; lista (paginada, filtrável por pasta); transforma um item em nota estruturada, liga e arquiva o original. |
| `inbox_dismiss` | Descarta vários itens que não valem nota (vão para `_processados`, marcados `discarded`). |
| `note_versions` / `note_restore` | Versões anteriores de uma nota e restauração (a versão atual também é guardada). |
| `link_suggest` | Menções sem link e notas de assunto parecido ainda não ligadas. |
| `vault_health` | Frontmatter incompleto, links quebrados, órfãs, notas fora de MOCs, títulos duplicados, conteúdo muito parecido (duplicata ou contradição), projetos parados, inbox antiga. |
| `moc_update` | Recria MOCs e o índice `.ai/`. |
| `changelog_read` | Últimas alterações. |

**Rastreabilidade:** toda escrita registra em `.ai/changelog.md` quem fez (`agente:<nome do cliente MCP>` ou `você (app)`), o quê e o motivo. As regras do vault pedem que as respostas citem as notas com `[[wikilinks]]`.

### Conectar

No app: Vaults de IA → **Conectar IA** → escolha o agente (veja *Outros agentes* abaixo). O servidor roda o próprio executável do app em modo Node (`ELECTRON_RUN_AS_NODE=1`), então não é preciso instalar nada.

Para desenvolvimento: `node electron/vault/mcp-server.cjs` (variáveis opcionais `NE_VAULTS_CONFIG`, `NE_MODEL_CACHE`, `NE_VAULTS_ROOT`, `NE_AGENT`).

### Importar conversas

**Importar conversas** cria uma nota por conversa na Inbox, com as mensagens em ordem, o link do original, os anexos e o frontmatter completo:

| De onde | Como exportar | Vai para |
| --- | --- | --- |
| Claude (site / Desktop) | Configurações → Privacidade → Exportar dados (.zip por e-mail). Inclui os projetos. | `00-Inbox/claude/` e `00-Inbox/claude/projetos/` |
| ChatGPT | Configurações → Controles de dados → Exportar dados (.zip por e-mail). Segue o ramo aberto de cada conversa. | `00-Inbox/chatgpt/` |
| Gemini | Google Takeout → Minha atividade → Apps do Gemini, formato **JSON**. Uma nota por dia, porque o Google não separa as conversas. | `00-Inbox/gemini/` |
| Claude Code | Lido direto de `~/.claude/projects` (pedidos, respostas e ferramentas usadas, sem os resultados das ferramentas). | `00-Inbox/claude-code/` |

- **Reimportar é seguro:** as conversas repetidas são puladas; as que continuaram são atualizadas, mantendo o resumo se você o editou; as já processadas ou descartadas não voltam.
- **Dados sensíveis:** com a opção ligada (padrão), chaves de API (Anthropic, OpenAI, GitHub, AWS, Google, Slack, Stripe…), tokens (JWT, Bearer), `senha: …`, chaves privadas, CPFs válidos e cartões válidos (Luhn) viram `[removido: …]` antes de gravar.
- **Claude Code automático:** Conectar IA → Claude Code → *Salvar sessões no vault automaticamente*. O app acrescenta um gatilho `SessionEnd` no `settings.json` do Claude Code (guardando uma cópia `.bak-notepad` antes e sem mexer nos seus outros gatilhos). O gatilho roda `"Notepad Everywhere.exe" --sync-claude-code`, que importa as sessões novas sem abrir janela. O app também faz isso ao abrir.

### Triagem da Inbox

O botão **Triagem** mostra um item por vez com três escolhas: *Virar nota* (título, tipo, resumo e tags; o original vai para `_processados`), *Descartar* ou *Pular*. Dá para marcar vários e descartar de uma vez, e filtrar por origem (Claude, Claude Code, ChatGPT, Gemini). Um agente faz o mesmo com `inbox_list` → `inbox_process` / `inbox_dismiss`.

### Versões

Antes de cada alteração (sua, de um agente ou de uma importação), a versão anterior da nota vai para `.ai/versions/`. O botão **Versões** de cada nota mostra quem fez cada troca e a diferença linha a linha, e tem **Restaurar**. As versões acompanham a nota quando ela é movida. Atualizar MOCs automaticamente não cria versão.

### Backup dos vaults

Quando o backup automático do app roda, os vaults são espelhados na mesma pasta do backup, em `Vaults/<nome>/`: os `.md` ficam abertos, com as versões e sem os embeddings. O botão **Backup dos vaults** faz um backup na hora e, em outro computador, lista os vaults do backup com **Restaurar neste PC**. A restauração nunca sobrescreve uma pasta existente.

### Outros agentes

Em **Conectar IA** há uma aba para cada agente:

| Agente | O que o app faz |
| --- | --- |
| Claude Desktop | Botão que acrescenta o servidor na configuração. |
| Claude Code | Comando `claude mcp add …` e o salvamento automático das sessões. |
| OpenBot | Campos prontos para copiar: nome, tipo stdio, comando, argumentos, variáveis. |
| Gemini CLI | Botão que acrescenta em `~/.gemini/settings.json`. |
| Antigravity | JSON e onde colar (MCP Servers → Manage → View raw config). |
| Codex | Botão que acrescenta a seção em `~/.codex/config.toml` (troca a antiga, se houver). |
| Hermes | Bloco YAML para `~/.hermes/config.yaml`. |
| Outro | JSON `mcpServers` padrão. |

Os botões que instalam guardam uma cópia `.bak-notepad` do arquivo antes. O ChatGPT no navegador só aceita servidores na internet (HTTPS), então não conecta a este servidor local.

## 5. Limites conhecidos

- Não há chat embutido: o "agente" é o Claude (ou outro cliente MCP) conectado. A aba "Contexto IA" monta um pacote de contexto para colar em qualquer chat.
- "Contradição" é detectada por semelhança: o sistema aponta pares muito parecidos e a IA precisa ler e comparar.
- O editor do app é de texto Markdown com pré-visualização (não é WYSIWYG).
- O modelo de embeddings precisa de internet na primeira busca por significado.
- A detecção de dados sensíveis pega os formatos mais comuns, não tudo. Revise a Inbox antes de pedir para a IA processar.
- Exportações do Gemini em HTML não são lidas: escolha JSON no Takeout.
