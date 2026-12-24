import { isMultipartIndex } from './detect'
import { normalizeBase, partTitle } from './titles'

/** 读取/清理历史分片页时允许的最大分片数上限（与 probeLegacyPartTitles 的 32 对齐，避免恶意大索引触发海量请求）。 */
const MAX_READABLE_PART_COUNT = 32

export interface MultipartPartDoc {
  part: number
  payload?: string
}

export function mergeMultipartIndex(
  indexDoc: unknown,
  partDocs: MultipartPartDoc[],
): Record<string, unknown> {
  if (!isMultipartIndex(indexDoc)) {
    return indexDoc as Record<string, unknown>
  }
  const index = indexDoc as Record<string, unknown>
  const n = index.partCount as number
  if (n > MAX_READABLE_PART_COUNT) {
    throw new Error(`分片数量超出允许上限（${n} > ${MAX_READABLE_PART_COUNT}）`)
  }
  const sorted = partDocs.slice().sort((a, b) => a.part - b.part)
  if (sorted.length !== n) {
    throw new Error(`分片数量不匹配：索引 ${n}，实际 ${sorted.length}`)
  }
  let payload = ''
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].part !== i + 1) {
      throw new Error(`缺少分片 part ${i + 1}`)
    }
    payload += sorted[i].payload ?? ''
  }
  return {
    documentFormat: 'Envelope',
    payloadEncoding: index.payloadEncoding ?? 'gzip+base64',
    meta: index.meta ?? {},
    payload,
  }
}

export function partTitlesFromIndex(indexDoc: unknown, base?: string): string[] | null {
  if (!isMultipartIndex(indexDoc)) return null
  const idx = indexDoc as Record<string, unknown>
  const n = idx.partCount as number
  if (n > MAX_READABLE_PART_COUNT) return null
  const b = normalizeBase(String(base ?? idx.base ?? ''))
  const out: string[] = []
  for (let i = 1; i <= n; i++) {
    out.push(partTitle(b, i))
  }
  return out
}
