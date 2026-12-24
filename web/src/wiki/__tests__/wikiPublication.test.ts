import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyUploadPlan, fetchPageJson, loadStructureData, previewUploadPlan, probeExistingPartCount } from '@/wiki/mwApiAdapter'
import type { MwApi, MwApiRequestResult } from '@/wiki/mwApiTypes'
import { wikiDataPageSource } from '@/workbench/document/sources/wikiDataPageSource'
import { buildEnvelopePackage } from '@/pure/envelope'
import type { Context } from '@/runtime/context'
import type { UploadPlan } from '@/util/wikiStructureData'

const title = 'Data:Structures/Layer_A.json'
const parts = ['Data:Structures/Layer_A_01.json', 'Data:Structures/Layer_A_02.json']
const single = previewUploadPlan('Layer_A', { id: 'new' })
const multi: UploadPlan = {
  base: 'Layer_A',
  mode: 'multipart',
  partCount: 2,
  pages: [title, ...parts].map(name => ({ title: name, text: '{}' })),
}

function resolved(data: MwApiRequestResult) {
  return {
    done(cb: (result: MwApiRequestResult) => void) {
      cb(data)
      return { fail() {} }
    },
  }
}

function wiki(existing: unknown, revid: number | null = 12, failAt = 0) {
  const writes: Record<string, unknown>[] = []
  const reads: Record<string, unknown>[] = []
  const api: MwApi = {
    get(params) {
      reads.push(params)
      const page = existing === null ? { title, missing: '' as const } : {
        title,
        revisions: [{
          revid: revid ?? undefined,
          slots: { main: { '*': JSON.stringify(existing) } },
        }],
      }
      return resolved({ query: { pages: { 1: page } } })
    },
    postWithToken(_, params) {
      writes.push(params)
      if (writes.length === failAt) return resolved({ error: { code: 'editconflict' } })
      return resolved({ edit: { result: 'Success', newrevid: 20 + writes.length } })
    },
  }
  vi.stubGlobal('mw', { Api: class { get = api.get; postWithToken = api.postWithToken } })
  return { api, writes, reads }
}

afterEach(() => vi.unstubAllGlobals())

describe('Wiki 索引发布顺序', () => {
  const existing = { documentFormat: 'Envelope/multipart', partCount: 2, base: 'Layer_A' }

  it('读取明确请求修订号，收回的是索引的修订号', async () => {
    const { api, reads, writes } = wiki(null)
    expect(await applyUploadPlan(api, multi)).toEqual({ lastRevisionId: 23 })
    expect(reads[0]).toMatchObject({ rvprop: 'ids|content' })
    expect(writes.map(p => p.title)).toEqual([...parts, title])
    expect(writes.every(p => p.action === 'edit' && p.createonly === 1)).toBe(true)
  })

  it('新分片写入失败时未触碰原索引或删除旧页', async () => {
    const { api, writes } = wiki({ id: 'old' }, 12, 2)
    await expect(applyUploadPlan(api, multi, { baserevid: 12 })).rejects.toThrow('editconflict')
    expect(writes.map(p => p.title)).toEqual(parts)
    expect(writes.every(p => p.action === 'edit' && p.createonly === 1)).toBe(true)
  })

  it('多片转单片写索引时发生冲突也不删旧片', async () => {
    const { api, writes } = wiki(existing, 12, 1)
    await expect(applyUploadPlan(api, single, { baserevid: 12 })).rejects.toThrow('editconflict')
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ action: 'edit', title, baserevid: 12, nocreate: 1 })
  })

  it('分片重名与无效索引都不得写入', async () => {
    const a = wiki(existing)
    await expect(applyUploadPlan(a.api, multi, { baserevid: 12 })).rejects.toThrow('另存')
    expect(a.writes).toHaveLength(0)
    for (const count of [0, -2, 1.5, 33, '3']) {
      const b = wiki({ ...existing, partCount: count })
      await expect(applyUploadPlan(b.api, single, { baserevid: 12 })).rejects.toThrow('索引无效')
      expect(b.writes).toHaveLength(0)
    }
  })

  it('禁止单独上传分片文件、上传无效分片索引、或覆盖已有结构的分片页', async () => {
    expect(() =>
      previewUploadPlan('Layer_A', {
        documentFormat: 'Envelope/part',
        part: 1,
        partCount: 2,
        base: 'Layer_A',
        payload: 'e30=',
      }),
    ).toThrow('完整场景文件')

    for (const badCount of [undefined, null, 0, -1, 1.5, '2', 33]) {
      expect(() =>
        previewUploadPlan('Layer_A', {
          documentFormat: 'Envelope/multipart',
          partCount: badCount,
          base: 'Layer_A',
        }),
      ).toThrow('完整场景文件')
    }

    const partTarget = wiki({
      documentFormat: 'Envelope/part',
      part: 1,
      partCount: 2,
      base: 'Other',
      payload: 'e30=',
    })
    await expect(applyUploadPlan(partTarget.api, single, { baserevid: 12 })).rejects.toThrow('分片')
    expect(partTarget.writes).toHaveLength(0)
  })

  it('旧基准、缺少当前修订及无基准另存到已存在页均不得写入', async () => {
    for (const revision of [null, 11, 12]) {
      const { api, writes } = wiki({ id: 'old' }, revision)
      const options = revision === 12 ? {} : { baserevid: 12 }
      await expect(applyUploadPlan(api, single, options)).rejects.toThrow()
      expect(writes).toHaveLength(0)
    }
  })

  it('格式 1 中仅 missing 空串可表示缺页。空响应、无效标题与非法 JSON 不得视为新页', async () => {
    expect(await fetchPageJson(wiki(null).api, title)).toEqual({ doc: null, revisionId: null })
    for (const page of [{ invalid: '' as const }, {}, { revisions: [{ slots: { main: { '*': 'bad' } } }] }]) {
      const { api, writes } = wiki(null)
      api.get = () => resolved({ query: { pages: { 1: page } } })
      await expect(applyUploadPlan(api, single)).rejects.toThrow()
      expect(writes).toHaveLength(0)
    }
  })

  it('格式 1 的 missing 空串在探测旧分片与合并加载中均被识别为缺页', async () => {
    const probeApi: MwApi = {
      get(params) {
        const titles = String(params.titles ?? '').split('|')
        const pages: Record<string, { title: string; missing?: '' }> = {}
        titles.forEach((t, i) => {
          pages[String(-1 - i)] = { title: t, missing: '' }
        })
        return resolved({ query: { pages } })
      },
      postWithToken() {
        throw new Error('unexpected write')
      },
    }
    expect(await probeExistingPartCount(probeApi, 'Layer_A')).toBe(0)

    let call = 0
    const loadApi: MwApi = {
      get() {
        call += 1
        if (call === 1) {
          return resolved({
            query: {
              pages: {
                1: {
                  title,
                  revisions: [{ revid: 12, slots: { main: { '*': JSON.stringify(existing) } } }],
                },
              },
            },
          })
        }
        return resolved({
          query: {
            pages: {
              '-1': { title: parts[0]!, missing: '' },
              2: {
                title: parts[1]!,
                revisions: [{ revid: 13, slots: { main: { '*': JSON.stringify({ part: 2, payload: 'e30=' }) } } }],
              },
            },
          },
        })
      },
      postWithToken() {
        throw new Error('unexpected write')
      },
    }
    await expect(loadStructureData(loadApi, 'Layer_A')).rejects.toThrow('分片数量不匹配')
  })
})

describe('旧单页作者修改', () => {
  const doc = buildEnvelopePackage({ id: 'legacy', author: 'A', gtnhVersion: '284', extension: '保留' })
  const baseline = { format_version: '2.0', meta: { author: 'A' }, frames: [{ index: 0 }] }
  function mockContext(remoteRevisionId: number | null, extra = {}) {
    const binding = { sourceId: 'wiki-data', locator: title, remoteRevisionId, saveBaseline: baseline }
    return {
      getDocumentBinding: () => ({ value: binding }),
      plainForSave: () => ({ plain: { ...baseline, ...extra, meta: { author: 'B' } } }),
      log: { setStatus() {} },
    } as unknown as Context
  }

  it('仅作者变化保持 payload 和全部额外字段，预览不写入', async () => {
    const { writes } = wiki(doc)
    const expected = { ...doc, meta: { ...doc.meta, author: 'B' } }
    const preview = await wikiDataPageSource.save(mockContext(12), { dryRun: true })
    expect(JSON.parse(preview.plan!.pages[0]!.text)).toEqual(expected)
    expect(writes).toHaveLength(0)
    const saved = await wikiDataPageSource.save(mockContext(12), {})
    expect(saved.revisionId).toBe(21)
    expect(JSON.parse(writes[0]!.text as string)).toEqual(expected)
  })

  it('作者和其他内容一起修改时不沿用旧正文', async () => {
    const { writes } = wiki(doc)
    await wikiDataPageSource.save(mockContext(12, { annotations: [{ id: 'keep' }] }), {})
    expect(JSON.parse(writes[0]!.text as string).payload).not.toBe(doc.payload)
  })

  it('无保存基准拒绝覆盖，预检冲突也通过统一错误码反馈', async () => {
    const { writes } = wiki(doc)
    await expect(wikiDataPageSource.save(mockContext(null), {})).rejects.toThrow('修订号')
    await expect(wikiDataPageSource.save(mockContext(11), {})).rejects.toMatchObject({ code: 'wiki-editconflict' })
    expect(writes).toHaveLength(0)
  })
})
