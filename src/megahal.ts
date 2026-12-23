import { KeywordOptions, Keywords } from './keywords'
import { SoothPredictor } from './sooth'
import { contextHash, notNull, zip } from './utils'
import JSZip from 'jszip'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const ERROR = 0
const FENCE = 1
const BLANK = 2

export interface MegaHALOptions extends KeywordOptions {
  /** Personality to train on construction. Defaults to `default`. */
  personality?: string
  /**
   * How many preceding words the forward and backward models condition on (the C version's
   * `order`, which defaults to 5 there). Higher orders give more coherent but less varied replies,
   * and need more training text. Minimum 2, default 2.
   *
   * The order is part of the trained brain: `load()` adopts the order the brain was saved with.
   */
  order?: number
  /**
   * Milliseconds `reply()` keeps generating candidate replies before picking the most surprising
   * one (the C version's `timeout`, 1 second there). Generation is synchronous and blocks the event
   * loop for this long. With 0, exactly `candidates` replies are generated. Default 0.
   */
  timeout?: number
  /** Minimum number of candidate replies `reply()` generates. Default 10. */
  candidates?: number
  /** Whether `reply()` learns from its input. Default true. */
  learning?: boolean
  /**
   * How candidate replies are ranked. Both sum how surprising the reply's keywords are; they differ
   * in what dampens the score of large replies:
   * - `'ruby'` divides by reply length (kranzky/megahal), which favours short replies.
   * - `'c'` divides by the number of keyword occurrences (the C version), which lets long replies
   *   that keep returning to the topic win.
   *
   * Default `'ruby'`.
   */
  scoring?: 'ruby' | 'c'
}

export class MegaHAL {
  public learning: boolean
  public timeout: number
  public candidates: number
  public scoring: 'ruby' | 'c'
  public keywords: Keywords
  public seed: SoothPredictor
  public fore: SoothPredictor
  public back: SoothPredictor
  public case: SoothPredictor
  public punc: SoothPredictor
  public brain: Record<string, number>
  public dictionary: Record<string, number>

  private _order: number
  private brainSize = 0
  private dictionarySize = 0
  private decodeCache: string[] = []

  // eslint-disable-next-line no-unused-vars
  constructor(personality?: string, options?: MegaHALOptions)
  // eslint-disable-next-line no-unused-vars
  constructor(options: MegaHALOptions)
  constructor(personalityOrOptions?: string | MegaHALOptions, options: MegaHALOptions = {}) {
    if (typeof personalityOrOptions === 'object') {
      options = personalityOrOptions
    } else if (personalityOrOptions) {
      options = { ...options, personality: personalityOrOptions }
    }

    this._order = MegaHAL.validateOrder(options.order ?? 2)
    this.learning = options.learning ?? true
    this.timeout = options.timeout ?? 0
    this.candidates = options.candidates ?? 10
    this.scoring = options.scoring ?? 'ruby'
    this.keywords = new Keywords(options)
    this.seed = new SoothPredictor(ERROR)
    this.fore = new SoothPredictor(ERROR)
    this.back = new SoothPredictor(ERROR)
    this.case = new SoothPredictor(ERROR)
    this.punc = new SoothPredictor(ERROR)
    this.brain = {}
    this.dictionary = {}
    this.clear()
    this.become(options.personality || 'default')
  }

  /**
   * Number of preceding words the forward and backward models condition on.
   */
  public get order(): number {
    return this._order
  }

  private static validateOrder(order: number): number {
    if (!Number.isInteger(order) || order < 2) {
      throw new Error(`Invalid order ${order}: must be an integer of at least 2`)
    }
    return order
  }

  /**
   * Clears all predictors and dictionaries.
   */
  public clear(): void {
    this.seed.clear()
    this.fore.clear()
    this.back.clear()
    this.case.clear()
    this.punc.clear()
    this.dictionary = { '<error>': ERROR, '<fence>': FENCE, '<blank>': BLANK }
    this.brain = {}
    this.syncSizes()
  }

  private syncSizes(): void {
    this.dictionarySize = this.mapLength(this.dictionary)
    this.brainSize = this.mapLength(this.brain)
    this.decodeCache = []
  }

  /**
   * Returns the length of a map object.
   */
  public mapLength(map: Record<string, unknown>): number {
    return Object.keys(map).length
  }

  /**
   * Trains the model using a file or an array of lines.
   */
  // eslint-disable-next-line no-unused-vars
  public async train(filename: string): Promise<void>
  // eslint-disable-next-line no-unused-vars
  public async train(lines: string[]): Promise<void>
  public async train(linesOrFilename: string[] | string): Promise<void> {
    if (typeof linesOrFilename === 'string') {
      const buff = await fs.readFile(linesOrFilename)
      const lines = buff.toString().split('\n')
      this._train(lines)
    } else if (Array.isArray(linesOrFilename)) {
      this._train(linesOrFilename)
    }
  }

  /**
   * Internal training method to process and learn from data lines.
   */
  private _train(data: string[]): void {
    data = data.map((x) => x.trim()).filter(Boolean)
    for (const line of data) {
      const [puncs, norms, words] = this._decompose(line)
      this._learn(puncs ?? [], norms ?? [], words ?? [])
    }
  }

  private static personalities: Record<string, string[]> = {}

  /**
   * Adds a new personality with the given name and data.
   */
  public static addPersonality(name: string, data: string[]): void {
    if (this.personalities[name]) {
      return
    }
    this.personalities[name] = data
  }

  /**
   * Lists all available personalities.
   */
  public static list(): string[] {
    return Object.keys(this.personalities)
  }

  /**
   * Saves the current state to a file.
   */
  public async save(filename: string): Promise<boolean> {
    try {
      const zip = new JSZip()
      const data = {
        version: 'MH11',
        order: this.order,
        learning: this.learning,
        brain: this.brain,
        dictionary: this.dictionary,
      }
      zip.file('dictionary', JSON.stringify(data))
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'megahal'))
      try {
        for (const name of ['seed', 'fore', 'back', 'case', 'punc'] as const) {
          const tmpFile = path.join(tmp, name)
          this[name].save(tmpFile)
          zip.file(name, await fs.readFile(tmpFile))
        }
      } finally {
        await fs.rm(tmp, { recursive: true, force: true })
      }

      const res = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
      await fs.writeFile(filename, res)
      return true
    } catch (e) {
      console.error(e)
      return false
    }
  }

  /**
   * Loads the state from a file, including the order the brain was trained with.
   */
  public async load(filename: string): Promise<void> {
    const zip = new JSZip()
    const data = await fs.readFile(filename)
    const loaded = await zip.loadAsync(data)
    const dict: {
      version: string
      order?: number
      learning: boolean
      brain: Record<string, number>
      dictionary: Record<string, number>
    } = await zip
      .file('dictionary')
      ?.async('string')
      .then((x) => JSON.parse(x))

    this._order = MegaHAL.validateOrder(dict.order ?? 2)
    this.learning = dict.learning
    this.brain = dict.brain
    this.dictionary = dict.dictionary
    this.syncSizes()

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'megahal'))
    try {
      for (const name of ['seed', 'fore', 'back', 'case', 'punc'] as const) {
        const content = await loaded.file(name)?.async('uint8array')
        if (!content) {
          throw new Error('Missing file')
        }
        const tmpFile = path.join(tmp, name)
        await fs.writeFile(tmpFile, content)
        this[name].load(tmpFile)
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  }

  /**
   * Changes the current personality and clears previous state.
   */
  public become(name = 'default'): void {
    if (!MegaHAL.personalities[name]) {
      throw new Error('No such personality')
    }
    this.clear()
    this._train(MegaHAL.personalities[name])
  }

  /**
   * Returns the brain ID of a context, creating it if needed. Used while learning.
   */
  private _getBrain(context: number[]): number {
    const key = contextHash(context)
    let id = this.brain[key]
    if (id === undefined) {
      id = this.brain[key] = this.brainSize++
    }
    return id
  }

  /**
   * Returns the brain ID of a context, or undefined if it was never learned. Used while replying,
   * so that generating replies does not grow the brain.
   */
  private _findBrain(context: number[]): number | undefined {
    return this.brain[contextHash(context)]
  }

  private _symbol(token: string): number {
    let symbol = this.dictionary[token]
    if (symbol === undefined) {
      symbol = this.dictionary[token] = this.dictionarySize++
    }
    return symbol
  }

  private _fences(length: number): number[] {
    return new Array(length).fill(FENCE)
  }

  /**
   * Generates a reply for the given input string.
   */
  public reply(input: string, error = '...'): string {
    const [puncs, norms, words] = this._decompose(input?.trim())

    const kwSymbols = this.keywords
      .extract(norms, (word) => this.dictionary[word] !== undefined)
      .map((kw) => this.dictionary[kw])
    const kwSet = new Set(kwSymbols)
    const inputKey = (norms ?? []).map((norm) => this.dictionary[norm]).join(',')

    const candidates: { utterance: number[]; score: number }[] = []
    const consider = (utterance: number[] | null) => {
      if (!utterance || utterance.join(',') === inputKey) return
      candidates.push({ utterance, score: this._calculateScore(utterance, kwSet) })
    }

    consider(this._generate([]))
    // Without keywords every candidate scores 0 and the first one wins, so the timeout is moot.
    const deadline = kwSymbols.length ? Date.now() + this.timeout : 0
    for (let n = 1; n < this.candidates || Date.now() < deadline; n++) {
      consider(this._generate(kwSymbols))
    }

    // Stable sort: among equal scores the earliest candidate wins.
    candidates.sort((a, b) => b.score - a.score)

    let reply: string | null = null
    for (const { utterance } of candidates) {
      reply = this._rewrite(utterance)
      if (reply != null) break
    }

    if (this.learning && norms) {
      this._learn(puncs!, norms, words!)
    }

    return reply || error
  }

  /**
   * Learns from punctuation, normalized, and word symbols.
   */
  private _learn(puncs: string[], norms: string[], words: string[]): void {
    if (!words.length) return

    const puncSyms = puncs.map((p) => this._symbol(p))
    const normSyms = norms.map((n) => this._symbol(n))
    const wordSyms = words.map((w) => this._symbol(w))

    let context: [number, number]
    let prev = FENCE

    // Seed: each norm next to its neighbours, used to start a reply from a keyword.
    for (const norm of normSyms.concat([FENCE])) {
      this.seed.observe(this._getBrain([prev, BLANK]), norm)
      this.seed.observe(this._getBrain([BLANK, norm]), prev)
      prev = norm
    }

    this._observeChain(this.fore, normSyms)
    this._observeChain(this.back, [...normSyms].reverse())

    // Case
    context = [FENCE, FENCE]
    for (const [word, norm] of zip(wordSyms, normSyms)) {
      context[1] = norm!
      this.case.observe(this._getBrain(context), word!)
      context[0] = word!
    }

    // Punc
    context = [FENCE, FENCE]
    for (const [punc, word] of zip(puncSyms, wordSyms.concat([FENCE]))) {
      context.push(word!)
      context.shift()
      this.punc.observe(this._getBrain(context), punc!)
    }
  }

  /**
   * Observes each symbol (and the closing fence) under every context length from 2 up to the
   * order, so generation can back off to a shorter context when the longest one was never seen.
   */
  private _observeChain(model: SoothPredictor, symbols: number[]): void {
    const history = this._fences(this.order)
    for (const symbol of symbols.concat([FENCE])) {
      for (let k = 2; k <= this.order; k++) {
        model.observe(this._getBrain(history.slice(-k)), symbol)
      }
      history.push(symbol)
      history.shift()
    }
  }

  /**
   * Returns the brain ID of the longest suffix of `history` the model has observations for.
   */
  private _longestContext(model: SoothPredictor, history: number[]): number | undefined {
    for (let k = Math.min(this.order, history.length); k >= 2; k--) {
      const id = this._findBrain(history.slice(-k))
      if (id !== undefined && model.count(id) > 0) return id
    }
    return undefined
  }

  /**
   * Scores an utterance by how surprising its keywords are to the forward and backward models,
   * averaging each keyword's probability over every context length that was observed.
   */
  private _calculateScore(utterance: number[], kwSet: Set<number>): number {
    const fore = this._surprise(this.fore, utterance, kwSet)
    const back = this._surprise(this.back, [...utterance].reverse(), kwSet)
    let score = fore.surprise + back.surprise

    // Ruby scoring damps by reply length, which favours short replies. C scoring damps by the
    // number of keyword occurrences instead, so longer replies that stay on topic can win.
    const size = this.scoring === 'c' ? fore.keywords + back.keywords : utterance.length
    if (size >= 8) {
      score /= Math.sqrt(size - 1)
    }
    if (size >= 16) {
      score /= size
    }

    return score
  }

  private _surprise(
    model: SoothPredictor,
    symbols: number[],
    kwSet: Set<number>,
  ): { surprise: number; keywords: number } {
    let surprise = 0
    let keywords = 0
    const history = this._fences(this.order)
    for (const symbol of symbols) {
      if (kwSet.has(symbol)) {
        keywords += 1
        let probability = 0
        let contexts = 0
        for (let k = 2; k <= this.order; k++) {
          const id = this._findBrain(history.slice(-k))
          if (id === undefined || model.count(id) === 0) continue
          probability += model.frequency(id, symbol)
          contexts += 1
        }
        if (probability > 0) {
          surprise -= Math.log2(probability / contexts)
        }
      }
      history.push(symbol)
      history.shift()
    }
    return { surprise, keywords }
  }

  /**
   * Generates an utterance, built around one of the keywords when there are any.
   */
  private _generate(kwSymbols: number[]): number[] | null {
    const keywords = new Set(kwSymbols)
    const keyword = this._selectKeyword(kwSymbols)

    let result: number[] | null
    if (keyword === undefined) {
      result = this._randomWalk(this.fore, this._fences(this.order), keywords)
    } else {
      const glue = this._seedGlue(keyword)
      if (!glue) return null
      const [a, b] = glue

      const foreStart = a === FENCE ? [...this._fences(this.order - 1), b] : [a, b]
      const fore = b === FENCE ? [] : this._randomWalk(this.fore, foreStart, keywords)
      if (!fore) return null

      // The backward walk continues from the start of what the forward walk produced, padded with
      // fences where the sentence ended, matching how the backward model was trained.
      const spine = [a, b, ...fore, ...this._fences(this.order)]
      const back =
        a === FENCE
          ? []
          : this._randomWalk(this.back, spine.slice(0, this.order).reverse(), keywords)
      if (!back) return null

      result = back.reverse().concat(
        [a, b].filter((s) => s !== FENCE),
        fore,
      )
    }

    return result?.length ? result : null
  }

  /**
   * Picks a random neighbour of the keyword from the seed model, returning the keyword pair in
   * sentence order. Either side may be a fence when the keyword starts or ends a sentence.
   */
  private _seedGlue(keyword: number): [number, number] | null {
    const contexts = (
      [
        [BLANK, keyword],
        [keyword, BLANK],
      ] as [number, number][]
    )
      .map((context) => {
        const id = this._findBrain(context)
        const count = id === undefined ? 0 : this.seed.count(id)
        if (!count) return null
        context[context.indexOf(BLANK)] = this.seed.select(
          id!,
          Math.floor(Math.random() * count) + 1,
        )
        return context
      })
      .filter(notNull) as [number, number][]

    return contexts[Math.floor(Math.random() * contexts.length)] ?? null
  }

  /**
   * Selects a random non-auxiliary keyword.
   */
  private _selectKeyword(kwSymbols: number[]): number | undefined {
    const aux = new Set([...this.keywords.auxiliary].map((a) => this.dictionary[a]))
    const syms = kwSymbols.filter((s) => !aux.has(s))
    return syms[Math.floor(Math.random() * syms.length)]
  }

  /**
   * Walks the model from the given context until it reaches a fence, preferring keywords: each
   * step draws up to 10 times and stops early on a keyword not used yet in this utterance.
   * Returns null if the walk reaches a context the model cannot continue from.
   */
  private _randomWalk(
    model: SoothPredictor,
    start: number[],
    keywords: Set<number>,
  ): number[] | null {
    const history = [...start]
    const results: number[] = []
    if (this._longestContext(model, history) === undefined) {
      return []
    }

    while (true) {
      const id = this._longestContext(model, history)
      if (id === undefined) return null
      const count = model.count(id)

      let symbol = ERROR
      for (let i = 0; i < 10; i++) {
        symbol = model.select(id, Math.floor(Math.random() * count) + 1)
        if (keywords.has(symbol)) {
          keywords.delete(symbol)
          break
        }
      }

      if (symbol === ERROR) return null
      if (symbol === FENCE) break
      results.push(symbol)
      history.push(symbol)
      if (history.length > this.order) history.shift()
    }

    return results
  }

  /**
   * Decomposes a line of text into punctuation, normalized, and word symbols.
   */
  private _decompose(
    line: string | undefined | null,
    maxLen = 1024,
  ): [string[] | null, string[] | null, string[] | null] {
    if (!line) return [null, null, null]

    if (line.length > maxLen) {
      line = ''
    }

    if (!line.length) {
      return [[], [], []]
    }

    const [puncs, words] = this._segment(line)
    const norms = words.map((word) => word.toUpperCase())

    return [puncs, norms, words]
  }

  /**
   * Segments a line of text into punctuation and words. The result alternates separator, word,
   * separator, ..., separator, so there is always one more separator than words; the outer
   * separators are empty strings when the line starts or ends with a word.
   */
  private _segment(line: string): [string[], string[]] {
    const sequence = this._characterSegmentation(line) ? line.split(/(\w)/) : line.split(/(\w+)/)

    if (/\w+/.test(sequence[sequence.length - 1])) {
      sequence.push('')
    }

    if (/\w+/.test(sequence[0])) {
      sequence.unshift('')
    }

    // Join words around a lone apostrophe or hyphen ("don't", "well-known") into one word.
    while (true) {
      const index = sequence.slice(1, -1).findIndex((item) => /^['-]$/.test(item))
      if (index === -1) break
      sequence.splice(index, 3, sequence.slice(index, index + 3).join(''))
    }

    const separators: string[] = []
    const words: string[] = []

    sequence.forEach((symbol, index) => {
      if (index % 2 === 0) {
        separators.push(symbol)
      } else {
        words.push(symbol)
      }
    })

    return [separators, words]
  }

  private _decode(symbol: number): string {
    if (this.decodeCache.length !== this.dictionarySize) {
      this.decodeCache = []
      for (const [token, sym] of Object.entries(this.dictionary)) {
        this.decodeCache[sym] = token
      }
    }
    return this.decodeCache[symbol]
  }

  /**
   * Rewrites a sequence of normalized symbols into a sentence.
   */
  private _rewrite(normSymbols: number[]): string | null {
    const count = (model: SoothPredictor, context: number[]) => {
      const id = this._findBrain(context)
      return id === undefined ? 0 : model.count(id)
    }

    // Choosing a casing for one word can leave no observed casing for the next, so retry from the
    // start a few times rather than backtracking an arbitrary distance.
    let wordSymbols: number[] = []
    let i = 0
    let retries = 0

    while (wordSymbols.length != normSymbols.length) {
      if (retries > 9) return null
      let failed = false
      const context = [i == 0 ? FENCE : wordSymbols[i - 1], normSymbols[i]]
      const caseCount = count(this.case, context)
      if (!(failed = caseCount == 0)) {
        const limit = Math.floor(Math.random() * caseCount) + 1
        wordSymbols.push(this.case.select(this._findBrain(context)!, limit))
      }

      if (wordSymbols.length == normSymbols.length) {
        failed = count(this.punc, [wordSymbols[wordSymbols.length - 1], FENCE]) == 0
      }
      if (failed) {
        retries += 1
        wordSymbols = []
        i = 0
        continue
      }
      i += 1
    }

    const puncSymbols: number[] = []
    const context = [FENCE, FENCE]
    for (const word of wordSymbols.concat([FENCE])) {
      context.push(word)
      context.shift()
      const id = this._findBrain(context)
      const puncCount = id === undefined ? 0 : this.punc.count(id)
      if (!puncCount) return null
      puncSymbols.push(this.punc.select(id!, Math.floor(Math.random() * puncCount) + 1))
    }

    return zip(puncSymbols, wordSymbols)
      .flat()
      .map((x) => (x === undefined ? '' : this._decode(x)))
      .join('')
  }

  /**
   * Checks if a line requires character segmentation.
   */
  private _characterSegmentation(_line: string): boolean {
    return false
  }
}
