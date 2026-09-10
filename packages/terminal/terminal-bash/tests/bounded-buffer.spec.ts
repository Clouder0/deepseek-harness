import { describe, expect, it } from 'vitest'
import { BoundedTextBuffer } from '@deepseek-ai/dsh-terminal-bash/src/session.ts'

/**
 * Reference implementation of the previous window algorithm: every append
 * re-derives the retained tail from the complete value. Behavior is the
 * contract; only the cost changed.
 */
class ReferenceWindow {
  private value = ''
  private dropped = false

  constructor(private readonly maxBytes: number, private readonly maxLines?: number) {}

  append(text: string): void {
    if (text.length === 0) return
    this.value += text
    if (this.maxLines !== undefined) {
      const lines = this.value.split('\n')
      if (lines.length > this.maxLines) {
        this.value = lines.slice(lines.length - this.maxLines).join('\n')
        this.dropped = true
      }
    }
    if (Buffer.byteLength(this.value) > this.maxBytes) {
      const chars = Array.from(this.value)
      let bytes = 0
      let start = chars.length
      while (start > 0) {
        const next = Buffer.byteLength(chars[start - 1] as string)
        if (bytes + next > this.maxBytes) break
        bytes += next
        start -= 1
      }
      this.value = chars.slice(start).join('')
      this.dropped = true
    }
  }

  snapshot(): { text: string; truncated: boolean } {
    return { text: this.value, truncated: this.dropped }
  }

  consume(): { delta: string; truncated: boolean } {
    const read = { delta: this.value, truncated: this.dropped }
    this.value = ''
    this.dropped = false
    return read
  }
}

const CHUNK_ALPHABET = [
  'a',
  'bcdefghij',
  'x'.repeat(40),
  '\n',
  '\n\n',
  'é',
  '中',
  '🙂',
  'crlf\r\n',
  'dsh> ',
  '\t',
]

function randomChunks(random: () => number, count: number): string[] {
  const chunks: string[] = []
  for (let index = 0; index < count; index += 1) {
    const parts = 1 + Math.floor(random() * 4)
    let chunk = ''
    for (let part = 0; part < parts; part += 1) {
      chunk += CHUNK_ALPHABET[Math.floor(random() * CHUNK_ALPHABET.length)] as string
    }
    chunks.push(chunk)
  }
  return chunks
}

/** Deterministic 32-bit generator so a failing sequence is reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

const BOUNDS = [
  { maxBytes: 1, maxLines: undefined },
  { maxBytes: 3, maxLines: undefined },
  { maxBytes: 8, maxLines: undefined },
  { maxBytes: 64, maxLines: undefined },
  { maxBytes: 128, maxLines: 2 },
  { maxBytes: 128, maxLines: 5 },
  { maxBytes: 1_000, maxLines: 3 },
  { maxBytes: 64, maxLines: 1 },
] as const

describe('BoundedTextBuffer matches the full-value window algorithm', () => {
  for (const { maxBytes, maxLines } of BOUNDS) {
    it(`keeps identical observations at maxBytes=${String(maxBytes)} maxLines=${String(maxLines)}`, () => {
      for (let seed = 1; seed <= 40; seed += 1) {
        const random = seededRandom(seed * 7919 + maxBytes + (maxLines ?? 0))
        const actual = new BoundedTextBuffer(maxBytes, maxLines)
        const expected = new ReferenceWindow(maxBytes, maxLines)
        for (const chunk of randomChunks(random, 25)) {
          actual.append(chunk)
          expected.append(chunk)
          expect(actual.snapshot()).toEqual(expected.snapshot())
          // An observation must not consume the window.
          expect(actual.snapshot()).toEqual(expected.snapshot())
        }
        expect(actual.consume()).toEqual(expected.consume())
        expect(actual.snapshot()).toEqual(expected.snapshot())
      }
    })
  }

  it('bounds a single oversized chunk on the UTF-8 byte boundary', () => {
    const actual = new BoundedTextBuffer(5)
    actual.append('中中中')
    // Three 3-byte characters cannot fit in 5 bytes; the newest complete
    // character is retained rather than a partial encoding.
    expect(actual.snapshot()).toEqual({ text: '中', truncated: true })
  })

  it('drops a partial leading character when the byte cut lands inside one', () => {
    const actual = new BoundedTextBuffer(5)
    actual.append('a中中')
    // 1 + 3 + 3 bytes; the window starts inside the first retained character
    // and advances to the next encoding boundary.
    expect(actual.snapshot()).toEqual({ text: '中', truncated: true })
  })

  it('keeps the newest lines when the line bound alone trims', () => {
    const actual = new BoundedTextBuffer(1_000, 2)
    actual.append('one\ntwo\nthree\n')
    expect(actual.snapshot()).toEqual({ text: 'three\n', truncated: true })
  })

  it('ignores empty appends and clears retained truncation on consume', () => {
    const actual = new BoundedTextBuffer(2)
    actual.append('')
    expect(actual.snapshot()).toEqual({ text: '', truncated: false })
    actual.append('abcd')
    expect(actual.snapshot()).toEqual({ text: 'cd', truncated: true })
    expect(actual.consume()).toEqual({ delta: 'cd', truncated: true })
    expect(actual.snapshot()).toEqual({ text: '', truncated: false })
    actual.append('ef')
    expect(actual.consume()).toEqual({ delta: 'ef', truncated: false })
  })

  it('fills a full window without per-append work proportional to the window', () => {
    // 4 MB window (the shipped default), 600 appends of 8 KB so the window is
    // pushed past its bound. The full-value algorithm re-derives the whole
    // window on each capped append and needs seconds here; the incremental
    // accounts need milliseconds.
    const actual = new BoundedTextBuffer(4 * 1024 * 1024)
    const chunk = `${'y'.repeat(8_191)}\n`
    const startedAt = performance.now()
    for (let index = 0; index < 600; index += 1) actual.append(chunk)
    const elapsed = performance.now() - startedAt
    expect(actual.snapshot().text.length).toBe(4 * 1024 * 1024)
    expect(elapsed).toBeLessThan(1_000)
  })
})
