/* Acesso aos Vaults de IA (arquivos .md no disco) pelo processo principal do Electron. */

export interface NoteBrief {
  id: string | null
  title: string
  path: string
  link: string
  type: 'atomic' | 'moc' | 'project' | 'reference' | 'inbox'
  status: string | null
  tags: string[]
  summary: string
  updated: string | null
}
export interface TreeFile extends NoteBrief {
  folder: string
  slug: string
  broken: number
  backlinks: number
  isTemplate: boolean
  isProcessed: boolean
}
export interface LinkRef extends NoteBrief {
  context: string
}
export interface VaultInfo {
  name: string
  path: string
  exists: boolean
}
export interface SearchResult extends NoteBrief {
  score: number
  why: string[]
}
export type Scope = { kind: 'vault' } | { kind: 'folder'; folder: string } | { kind: 'note'; note: string }

interface NativeVault {
  call<T = any>(method: string, ...args: any[]): Promise<T>
  onChanged(cb: (d: { vault: string; file: string }) => void): () => void
  onProgress?(cb: (d: { vault: string; done: number; total: number; notes: number }) => void): () => void
}
export const nativeVault: NativeVault | undefined = (window as any).nativeVault

/** chama o processo principal e devolve só a mensagem de erro (sem o prefixo do Electron) */
export async function vcall<T = any>(method: string, ...args: any[]): Promise<T> {
  if (!nativeVault) throw new Error('Os Vaults de IA funcionam no app instalado.')
  try {
    return await nativeVault.call<T>(method, ...args)
  } catch (e: any) {
    throw new Error(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
  }
}

export const TYPE_LABEL: Record<NoteBrief['type'], string> = { atomic: 'Nota atômica', moc: 'MOC (índice)', project: 'Projeto', reference: 'Referência', inbox: 'Inbox' }
export const TYPE_COLOR: Record<NoteBrief['type'], string> = { atomic: '#3b82f6', moc: '#f59e0b', project: '#22c55e', reference: '#a855f7', inbox: '#94a3b8' }
