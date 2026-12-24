import { describe, expect, it } from 'vitest'

import { decodeEnvelope } from '@/adapters/files/envelopeCodec'
import { RuntimeDocument } from '@/context/runtimeDocument'
import { buildEnvelopePackage } from '@/pure/envelope'

describe('Envelope 写入端上限与多帧共享调色板往返', () => {
  it('buildEnvelopePackage 在上限前一字节与刚好到上限通过，超一字节拒绝且带错误码', () => {
    const plain = { id: 'write-edge', data: 'M'.repeat(400) }
    const exactBytes = new TextEncoder().encode(JSON.stringify({ data: plain.data })).byteLength

    expect(buildEnvelopePackage(plain, { maxDecompressedBytes: exactBytes + 1 }).documentFormat).toBe('Envelope')
    expect(buildEnvelopePackage(plain, { maxDecompressedBytes: exactBytes }).documentFormat).toBe('Envelope')

    let caught: (Error & { code?: string; maxBytes?: number; actualBytes?: number }) | null = null
    try {
      buildEnvelopePackage(plain, { maxDecompressedBytes: exactBytes - 1 })
    } catch (e) {
      caught = e as Error & { code?: string; maxBytes?: number; actualBytes?: number }
    }
    expect(caught).not.toBeNull()
    expect(caught?.code).toBe('envelope-payload-too-large')
    expect(caught?.maxBytes).toBe(exactBytes - 1)
    expect(caught?.actualBytes).toBe(exactBytes)
  })

  it('高压缩多帧共享大 NBT 调色板保存时提升至根级并保持紧凑往返可读', () => {
    const bigNbt = {
      id: 'Chest',
      Items: Array.from({ length: 8 }, (_, slot) => ({
        Slot: slot,
        tag: { pages: Array.from({ length: 10 }, () => '一'.repeat(120)) },
      })),
    }
    const rootPalette = [
      { registryId: 'air', meta: 0 },
      { registryId: 'minecraft:chest', meta: 2, renderMode: 'BlockModel', nbt: bigNbt },
    ]
    const frameCount = 40
    const v2 = {
      format_version: '2.0',
      id: 'multi-frame-shared',
      meta: { name: 'multi', author: 'Alice', created_at_ms: 0, description: '', tags: [], origin: { x: 0, y: 0, z: 0 } },
      blockPalette: rootPalette,
      frames: Array.from({ length: frameCount }, (_, index) => ({
        index,
        structure: {
          geometryPhase: 'baked',
          cellGrid: [[[1]]],
        },
      })),
      annotations: [],
      labels: [],
    }

    const doc = RuntimeDocument.fromV2Plain(v2)
    expect(doc).not.toBeNull()
    expect(doc!.frameCount).toBe(frameCount)

    const serialized = doc!.serialize()
    expect(Array.isArray(serialized.blockPalette)).toBe(true)
    const frames = serialized.frames as Array<{ structure?: Record<string, unknown> }>
    expect(frames).toHaveLength(frameCount)
    // 帧内不重复携带 blockPalette，正文保持紧凑而非 N 倍膨胀
    for (const f of frames) {
      expect(f.structure?.blockPalette).toBeUndefined()
    }
    const serializedBytes = new TextEncoder().encode(JSON.stringify(serialized)).byteLength
    const singlePaletteBytes = new TextEncoder().encode(JSON.stringify(rootPalette)).byteLength
    expect(serializedBytes).toBeLessThan(singlePaletteBytes * 3)

    // Envelope 往返后再次解析，帧数与方块完整一致
    const envelope = buildEnvelopePackage(serialized)
    const decoded = decodeEnvelope(envelope)
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      const reopened = RuntimeDocument.fromV2Plain(decoded.value.plain)
      expect(reopened).not.toBeNull()
      expect(reopened!.frameCount).toBe(frameCount)
      expect(reopened!.frame(frameCount - 1)?.grid?.at({ x: 0, y: 0, z: 0 })?.name).toBe('chest')
    }
  })
})
