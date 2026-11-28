// Processo separado só para o modelo de embeddings (busca por significado).
// Ele é encerrado quando fica parado, e aí toda a memória do modelo (~400 MB) volta para o sistema.
'use strict'
const fs = require('node:fs')
let fe = null
process.on('message', async (msg) => {
  try {
    if (!fe) {
      const { pipeline, env } = require('@huggingface/transformers')
      if (msg.cacheDir) {
        fs.mkdirSync(msg.cacheDir, { recursive: true })
        env.cacheDir = msg.cacheDir
      }
      fe = await pipeline('feature-extraction', msg.model, { dtype: 'q8' })
    }
    const out = []
    for (let i = 0; i < msg.texts.length; i += 16) {
      const t = await fe(msg.texts.slice(i, i + 16), { pooling: 'mean', normalize: true })
      for (const v of t.tolist()) out.push(v.map((x) => Math.round(x * 1e4) / 1e4))
    }
    process.send({ id: msg.id, vectors: out })
  } catch (e) {
    process.send({ id: msg.id, error: String((e && e.message) || e) })
  }
})
process.on('disconnect', () => process.exit(0))
