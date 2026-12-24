import { buildEnvelopePackage } from '@/pure/envelope'
import {
  applyUploadPlan,
  createWikiApi,
  fetchPageJson,
  WikiApiError,
  isEditConflictError,
  isWikiApiAvailable,
  loadStructureData,
  previewUploadPlan,
} from '@/wiki/mwApiAdapter'
import { WIKI_DEFAULT_EDIT_SUMMARY } from '@/wiki/wikiEditSummary'
import { displayNameFromLocator } from '@/wiki/wikiUrls'
import { indexTitle, normalizeBase } from '@/util/wikiStructureData'
import type { DocumentBinding, DocumentLoadResult, DocumentSaveResult, DocumentSource } from '../types'
import { hasWikiRemoteChanges } from '@/wiki/wikiRemoteDirty'
import { decodeEnvelopePayload, isEnvelopeDocument } from '@/render/data/compactSceneDocument'

/** 旧单页只修改作者时，保留原压缩正文、包版本和未编辑字段。其他编辑仍由内核投影保存。 */
async function legacyAuthorUpdate(binding: DocumentBinding, plain: Readonly<Record<string, unknown>>) {
  const before = binding.saveBaseline
  if (binding.sourceId !== 'wiki-data' || !before || binding.remoteRevisionId == null) return null
  const oldMeta = before.meta as Record<string, unknown> | undefined
  const newMeta = plain.meta as Record<string, unknown> | undefined
  if (typeof oldMeta?.author !== 'string' || typeof newMeta?.author !== 'string'
    || newMeta.author === oldMeta.author) return null
  const originalAuthor = { ...plain, meta: { ...newMeta, author: oldMeta.author } }
  if (hasWikiRemoteChanges(before, originalAuthor)) return null

  const { doc, revisionId } = await fetchPageJson(createWikiApi(), binding.locator)
  if (revisionId !== binding.remoteRevisionId) {
    throw new WikiApiError('页面已变化，请重新加载', 'editconflict')
  }
  if (!isEnvelopeDocument(doc) || doc.meta?.author !== oldMeta.author) return null
  const inner = await decodeEnvelopePayload(doc)
  if ('format_version' in inner || 'meta' in inner || 'author' in inner) return null
  return { ...doc, meta: { ...doc.meta, author: newMeta.author } }
}

export const wikiDataPageSource: DocumentSource = {
  id: 'wiki-data',
  label: 'Wiki Data',

  poll(_ctx) {
    return isWikiApiAvailable()
  },

  async load(_ctx, props): Promise<DocumentLoadResult> {
    const title = String(props.title ?? props.locator ?? '')
    const api = createWikiApi()
    const loaded = await loadStructureData(api, title)
    return {
      raw: loaded.raw,
      locator: loaded.locator,
      revisionId: loaded.revisionId,
      displayName: loaded.base,
    }
  },

  async save(ctx, props): Promise<DocumentSaveResult> {
    const binding = ctx.getDocumentBinding().value
    const base =
      props.saveAsBase != null
        ? normalizeBase(String(props.saveAsBase))
        : displayNameFromLocator(binding.locator)
    // 产物改由**内核投影**给出（未装配自动回落旧文档）。
    const plain = ctx.plainForSave().plain
    if (!plain) throw new Error('无场景可保存')
    const baserevid = props.saveAsBase != null ? null : binding.remoteRevisionId
    if (!props.dryRun && props.saveAsBase == null && baserevid == null) {
      throw new WikiApiError('缺少原页面修订号，请重新加载或另存为新名称')
    }
    try {
      const preserved = props.saveAsBase == null ? await legacyAuthorUpdate(binding, plain) : null
      const plan = previewUploadPlan(base, preserved ?? buildEnvelopePackage(plain))
      if (props.dryRun) return { plan }
      const api = createWikiApi()
      const { lastRevisionId } = await applyUploadPlan(api, plan, {
        summary: props.summary ?? binding.pendingSaveSummary ?? WIKI_DEFAULT_EDIT_SUMMARY,
        baserevid,
        onProgress: msg => {
          ctx.log.setStatus(msg)
        },
      })
      return { revisionId: lastRevisionId, plan }
    } catch (err) {
      if (isEditConflictError(err)) {
        throw Object.assign(new Error('页面已被他人修改，请重新载入后再保存。'), {
          code: 'wiki-editconflict',
        })
      }
      throw err
    }
  },
}

export function wikiLocatorForBase(base: string): string {
  return indexTitle(normalizeBase(base))
}

export function wikiBaseFromBinding(locator: string): string {
  return displayNameFromLocator(locator)
}
