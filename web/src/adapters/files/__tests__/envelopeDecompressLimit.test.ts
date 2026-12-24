import pako from 'pako'
import { describe, expect, it } from 'vitest'

import {
  COMPACT_PAYLOAD_ENCODING,
  MAX_ENVELOPE_DECOMPRESSED_BYTES,
  PLAIN_BASE64_PAYLOAD_ENCODING,
  decodeEnvelope,
  decodeEnvelopePayload,
} from '@/adapters/files/envelopeCodec'

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

describe('Envelope 解压字节上限防护', () => {
  it('默认上限为 128 MiB', () => {
    expect(MAX_ENVELOPE_DECOMPRESSED_BYTES).toBe(128 * 1024 * 1024)
  })

  it('高压缩比 gzip 炸弹在流式解压阶段即被拒绝（不耗尽内存）', () => {
    // 256 KiB 重复 JSON 文本压缩后仅数百字节，配合 64 KiB 上限验证流式中止
    const bigJson = JSON.stringify({ pad: 'A'.repeat(256 * 1024) })
    const gz = pako.gzip(new TextEncoder().encode(bigJson))
    expect(gz.byteLength).toBeLessThan(2048)

    const b64 = bytesToBase64(gz)
    const res = decodeEnvelope(
      {
        documentFormat: 'Envelope',
        payloadEncoding: COMPACT_PAYLOAD_ENCODING,
        meta: { id: 'bomb' },
        payload: b64,
      },
      { maxDecompressedBytes: 64 * 1024 },
    )
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.params.reason).toBe('envelopePayloadTooLarge')
      expect(res.error.params.maxBytes).toBe(64 * 1024)
    }
  })

  it('未压缩 base64(json) 超过字节上限时同样拒绝', () => {
    const bigJson = JSON.stringify({ pad: 'B'.repeat(4096) })
    const b64 = bytesToBase64(new TextEncoder().encode(bigJson))
    const res = decodeEnvelopePayload(PLAIN_BASE64_PAYLOAD_ENCODING, b64, {
      maxDecompressedBytes: 1024,
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.params.reason).toBe('envelopePayloadTooLarge')
    }
  })

  it('合法小型 gzip Envelope 在上限内正常解码', () => {
    const json = JSON.stringify({ geometryPhase: 'baked', blockPalette: [] })
    const b64 = bytesToBase64(pako.gzip(new TextEncoder().encode(json)))
    const res = decodeEnvelope(
      {
        documentFormat: 'Envelope',
        payloadEncoding: COMPACT_PAYLOAD_ENCODING,
        meta: { id: 'ok-scene' },
        payload: b64,
      },
      { maxDecompressedBytes: 64 * 1024 },
    )
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.meta.id).toBe('ok-scene')
      expect(res.value.inner.geometryPhase).toBe('baked')
    }
  })

  it('跨多块合法 gzip Envelope（>100 KiB）往返内容完整且不被复写', () => {
    const entries = Array.from({ length: 4000 }, (_, i) => `block_${i}_value_${(i * 2654435761) >>> 0}`)
    const json = JSON.stringify({ geometryPhase: 'baked', entries })
    const raw = new TextEncoder().encode(json)
    expect(raw.byteLength).toBeGreaterThan(100_000)
    const b64 = bytesToBase64(pako.gzip(raw))
    const res = decodeEnvelope({
      documentFormat: 'Envelope',
      payloadEncoding: COMPACT_PAYLOAD_ENCODING,
      meta: { id: 'multi-chunk' },
      payload: b64,
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.value.inner.entries).toEqual(entries)
    }
  })

  it('截断的 gzip 流必须显式报错', () => {
    const gz = pako.gzip(new TextEncoder().encode(JSON.stringify({ a: 1, b: 'hello'.repeat(100) })))
    const truncated = gz.subarray(0, Math.max(4, gz.byteLength - 10))
    const res = decodeEnvelope({
      documentFormat: 'Envelope',
      payloadEncoding: COMPACT_PAYLOAD_ENCODING,
      meta: { id: 'truncated' },
      payload: bytesToBase64(truncated),
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.params.reason).toBe('envelopePayloadNotGzip')
    }
  })
})
