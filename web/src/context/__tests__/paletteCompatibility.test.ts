import { describe, expect, it } from 'vitest'
import { RuntimeDocument } from '@/context/runtimeDocument'
import { readEnvelopeLayers } from '@/render/data/compactSceneDocument'
import tierOnly from './fixtures/multiblock-tier-only.json'

describe('V2 调色板兼容', () => {
  const air = { registryId: 'air', meta: 0 }
  const origin = { x: 0, y: 0, z: 0 }

  it('同一文档中，旧帧优先取局部表，新帧可共用根表', () => {
    const structure = { geometryPhase: 'baked', cellGrid: [[[1]]] }
    const doc = RuntimeDocument.fromV2Plain({
      format_version: '2.0',
      id: 'mixed',
      blockPalette: [air, { registryId: 'minecraft:diamond_block', meta: 1 }],
      frames: [
        { index: 0, structure: { ...structure, blockPalette: [air, { registryId: 'minecraft:stone', meta: 3 }] } },
        { index: 1, structure },
      ],
    })!
    const blocks = (d: RuntimeDocument) => d.frames.map(f => f.grid?.at(origin)?.meta)
    expect(blocks(doc)).toEqual([3, 1])
    expect(blocks(RuntimeDocument.fromV2Plain(doc.serialize())!)).toEqual([3, 1])
  })

  it('多方块根表用于通道装配，兼容性回退不会把取证网格变成普通帧', async () => {
    const { inner, plain } = await readEnvelopeLayers(tierOnly)
    const frames = (plain.frames as Record<string, unknown>[]).map((f, i) => i === 0
      ? { ...f, structure: { geometryPhase: 'baked', cellGrid: [[[1]]] } }
      : f)
    const doc = RuntimeDocument.fromV2Plain(
      { ...plain, format_version: '2.0', frames },
      { multiblockSource: inner },
    )!
    expect(doc.isMultiblock).toBe(true)
    expect(doc.frames[0]?.grid).toBeNull()
    expect(doc.frames[0]?.multiblock).toBeTruthy()
  })
})
