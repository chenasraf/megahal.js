import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import MegaHAL from '../src/index'
import '@/personalities/sherlock'

interface Internals {
  _seedGlue(_keyword: number): [number, number] | null
  _segment(_line: string): [string[], string[]]
  _generate(_keywords: number[]): number[] | null
  _calculateScore(_utterance: number[], _keywords: Set<number>): number
}
const internals = (m: MegaHAL) => m as unknown as Internals

describe('megahal', () => {
  let tmpDir: string
  jest.retryTimes(10, { logErrorsBeforeRetry: true })

  let megahal: MegaHAL

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'megahal'))
  })

  beforeEach(async () => {
    megahal = new MegaHAL()
  })

  describe('list', () => {
    it('returns an array of all personalities', () => {
      const ls = MegaHAL.list()
      expect(ls).toContain('sherlock')
      expect(ls).toContain('default')
    })
  })

  describe('clear', () => {
    it('should clear all internal state', () => {
      megahal = new MegaHAL()
      megahal.clear()
      megahal.reply('one two three four five')
      const start = megahal.brain['1;1']
      expect(megahal.mapLength(megahal.dictionary)).toBe(15)
      expect(megahal.mapLength(megahal.brain)).toBe(33)
      expect(megahal.seed.count(megahal.brain['1;2'])).toBeGreaterThan(0)
      expect(megahal.fore.count(start)).toBeGreaterThan(0)
      expect(megahal.back.count(start)).toBeGreaterThan(0)

      megahal.clear()
      expect(megahal.mapLength(megahal.dictionary)).toBe(3)
      expect(megahal.mapLength(megahal.brain)).toBe(0)
      expect(megahal.fore.count(start)).toBe(0)
      expect(megahal.back.count(start)).toBe(0)
    })
  })

  describe('save', () => {
    it('should save the internal state', async () => {
      const tmpFile = path.join(tmpDir, 'megahal-save.zip')
      megahal.clear()
      megahal.reply('one two three four five')

      const state = await megahal.save(tmpFile)
      expect(state).toBe(true)

      megahal.clear()
      expect(megahal.reply('')).toBe('...')
      await megahal.load(tmpFile)

      expect(megahal.reply('')).toBe('one two three four five')
    })
  })

  describe('become', () => {
    it('switches to another personality', () => {
      expect(megahal.reply('holmes')).not.toMatch(/watson/i)
      megahal.become('sherlock')
      expect(megahal.reply('holmes')).toMatch(/watson/i)
    })
  })

  describe('reply', () => {
    it('swaps keywords', () => {
      expect(megahal.reply('why')).toMatch(/because/i)
    })

    it('does not grow the brain while generating', () => {
      megahal.learning = false
      const size = megahal.mapLength(megahal.brain)
      for (let i = 0; i < 20; i++) megahal.reply('what do you think about cheese and wine?')
      expect(megahal.mapLength(megahal.brain)).toBe(size)
    })

    it('starts replies from different neighbours of a keyword', () => {
      megahal.clear()
      megahal.train(['the cat sat', 'a cat ran', 'my cat ate', 'one cat slept'])
      const pairs = new Set<string>()
      for (let i = 0; i < 100; i++) {
        pairs.add(JSON.stringify(internals(megahal)._seedGlue(megahal.dictionary['CAT'])))
      }
      expect(pairs.size).toBeGreaterThan(2)
    })

    it('scores keywords against the backward model', () => {
      const back = jest.spyOn(megahal.back, 'frequency')
      megahal.reply('tell me about the computer')
      expect(back).toHaveBeenCalled()
    })

    it('keeps generating candidates until the timeout', () => {
      megahal = new MegaHAL({ timeout: 300 })
      const generate = jest.spyOn(internals(megahal), '_generate')
      const start = Date.now()
      megahal.reply('tell me about the computer')
      expect(Date.now() - start).toBeGreaterThanOrEqual(300)
      expect(generate.mock.calls.length).toBeGreaterThan(100)
    })
  })

  describe('segmentation', () => {
    const segment = (line: string) => internals(megahal)._segment(line)

    it('keeps words with apostrophes and hyphens whole', () => {
      expect(segment("I'm here now")).toEqual([
        ['', ' ', ' ', ''],
        ["I'm", 'here', 'now'],
      ])
      expect(segment('a well-known fact.')).toEqual([
        ['', ' ', ' ', '.'],
        ['a', 'well-known', 'fact'],
      ])
      expect(segment('x-y-z')).toEqual([['', ''], ['x-y-z']])
    })

    it('replies with contractions intact', () => {
      megahal.clear()
      megahal.train(["I don't know what you're saying"])
      expect(megahal.reply('')).toBe("I don't know what you're saying")
    })
  })

  describe('order', () => {
    it('defaults to 2 and rejects values below it', () => {
      expect(megahal.order).toBe(2)
      expect(() => new MegaHAL({ order: 1 })).toThrow()
    })

    it('learns and replies at a higher order', () => {
      megahal = new MegaHAL({ order: 5 })
      expect(megahal.order).toBe(5)
      expect(megahal.reply('tell me about the computer')).not.toBe('...')
      expect(megahal.brain['1;1;1;1;1']).toBeDefined()
    })

    it('is restored by load', async () => {
      const tmpFile = path.join(tmpDir, 'megahal-order.zip')
      const trained = new MegaHAL({ order: 4 })
      trained.clear()
      trained.reply('one two three four five')
      await trained.save(tmpFile)

      await megahal.load(tmpFile)
      expect(megahal.order).toBe(4)
      expect(megahal.reply('')).toBe('one two three four five')
    })
  })

  describe('scoring', () => {
    const line = 'one two three four five six seven eight nine ten'
    const score = (scoring: 'ruby' | 'c') => {
      const m = new MegaHAL({ scoring })
      m.clear()
      m.train([line, 'one two three four five six seven eight nine eleven'])
      const utterance = line
        .toUpperCase()
        .split(' ')
        .map((w) => m.dictionary[w])
      return internals(m)._calculateScore(utterance, new Set([m.dictionary['TEN']]))
    }

    it('damps by reply length with ruby scoring and by keyword count with c scoring', () => {
      expect(score('ruby')).toBeGreaterThan(0)
      expect(score('c')).toBeCloseTo(score('ruby') * Math.sqrt(9))
    })
  })

  describe('keywords', () => {
    const known = () => true

    it('applies every swap for a word', () => {
      const kw = new MegaHAL({
        swap: [
          ['CAT', 'DOG'],
          ['cat', 'mouse'],
        ],
      }).keywords
      expect(kw.extract(['CAT'], known)).toEqual(['DOG', 'MOUSE'])
    })

    it('skips banned words', () => {
      const kw = new MegaHAL({ banned: ['cheese'] }).keywords
      expect(kw.extract(['CHEESE', 'WINE'], known)).toEqual(['WINE'])
    })

    it('uses auxiliary words only alongside other keywords', () => {
      const kw = new MegaHAL({ auxiliary: ['MY'], banned: [], swap: [] }).keywords
      expect(kw.extract(['MY'], known)).toEqual([])
      expect(kw.extract(['MY', 'CAT'], known)).toEqual(['CAT', 'MY'])
    })

    it('uses greeting words for empty input', () => {
      const kw = new MegaHAL({ greeting: ['yo'] }).keywords
      expect(kw.extract([], known)).toEqual(['YO'])
    })
  })

  describe('train', () => {
    it('learns from a text file', async () => {
      const tmpFile = path.join(tmpDir, 'megahal-train.txt')
      await fs.writeFile(tmpFile, 'one two three four five')

      megahal.clear()
      expect(megahal.reply('')).toBe('...')
      await megahal.train(tmpFile)
      expect(megahal.reply('')).toBe('one two three four five')
    })
  })
})
