import fs from 'node:fs'

export interface SoothContext {
  id: number
  count: number
  statisticsSize: number
  statistics: SoothStatistic[]
}

export interface SoothStatistic {
  event: number
  count: number
}

export class SoothPredictor {
  public errorEvent: number
  private contexts: SoothContext[] = []
  private contextsSize = 0

  constructor(errorEvent = 0) {
    this.errorEvent = errorEvent
  }

  /**
   * Clears all contexts.
   */
  public clear(): void {
    this.contexts = []
    this.contextsSize = 0
  }

  /**
   * Saves the predictor state to a file.
   */
  public save(filename: string): boolean {
    try {
      let size = 12
      for (let i = 0; i < this.contextsSize; i++) {
        size += 12 + this.contexts[i].statisticsSize * 8
      }

      const buffer = Buffer.alloc(size)
      buffer.write('MH11', 0, 'utf8')
      buffer.writeInt32LE(this.errorEvent, 4)
      buffer.writeInt32LE(this.contextsSize, 8)

      let offset = 12
      for (let i = 0; i < this.contextsSize; i++) {
        const context = this.contexts[i]
        buffer.writeInt32LE(context.id, offset)
        buffer.writeInt32LE(context.count, offset + 4)
        buffer.writeInt32LE(context.statisticsSize, offset + 8)
        offset += 12
        for (let j = 0; j < context.statisticsSize; j++) {
          buffer.writeInt32LE(context.statistics[j].event, offset)
          buffer.writeInt32LE(context.statistics[j].count, offset + 4)
          offset += 8
        }
      }

      fs.writeFileSync(filename, buffer)
      return true
    } catch (error) {
      console.error('Error saving SoothPredictor:', error)
      return false
    }
  }

  /**
   * Loads the predictor state from a file.
   */
  public load(filename: string): boolean {
    try {
      const fileBuffer = fs.readFileSync(filename)

      // Verify the header
      if (fileBuffer.toString('utf8', 0, 4) !== 'MH11') {
        return false
      }

      this.clear()

      this.errorEvent = fileBuffer.readInt32LE(4)
      this.contextsSize = fileBuffer.readInt32LE(8)

      if (this.contextsSize === 0) {
        return true
      }

      let offset = 12
      this.contexts = new Array(this.contextsSize)

      for (let i = 0; i < this.contextsSize; i++) {
        const id = fileBuffer.readInt32LE(offset)
        const count = fileBuffer.readInt32LE(offset + 4)
        const statisticsSize = fileBuffer.readInt32LE(offset + 8)
        offset += 12

        const statistics = new Array(statisticsSize)
        for (let j = 0; j < statisticsSize; j++) {
          const event = fileBuffer.readInt32LE(offset)
          const count = fileBuffer.readInt32LE(offset + 4)
          statistics[j] = { event, count }
          offset += 8
        }

        this.contexts[i] = { id, count, statisticsSize, statistics }
      }

      return true
    } catch (error) {
      console.error('Error loading SoothPredictor:', error)
      this.clear()
      return false
    }
  }

  /**
   * Finds the context for the given ID, inserting an empty one when `create` is set.
   * Read-only queries never insert, so asking about unseen contexts does not grow the model.
   */
  // eslint-disable-next-line no-unused-vars
  private findContext(id: number, create: true): SoothContext
  // eslint-disable-next-line no-unused-vars
  private findContext(id: number, create?: false): SoothContext | undefined
  private findContext(id: number, create = false): SoothContext | undefined {
    let low = 0
    let high = this.contextsSize - 1
    while (low <= high) {
      const mid = (low + high) >>> 1
      const context = this.contexts[mid]
      if (context.id < id) {
        low = mid + 1
      } else if (context.id > id) {
        high = mid - 1
      } else {
        return context
      }
    }
    if (!create) return undefined

    const context: SoothContext = { id, count: 0, statisticsSize: 0, statistics: [] }
    this.contexts.splice(low, 0, context)
    this.contextsSize += 1
    return context
  }

  /**
   * Finds the statistic for the given event, inserting an empty one when `create` is set.
   */
  // eslint-disable-next-line no-unused-vars
  private findStatistic(context: SoothContext, event: number, create: true): SoothStatistic
  /* eslint-disable no-unused-vars */
  private findStatistic(
    context: SoothContext,
    event: number,
    create?: false,
  ): SoothStatistic | undefined
  /* eslint-enable no-unused-vars */
  private findStatistic(
    context: SoothContext,
    event: number,
    create = false,
  ): SoothStatistic | undefined {
    let low = 0
    let high = context.statisticsSize - 1
    while (low <= high) {
      const mid = (low + high) >>> 1
      const statistic = context.statistics[mid]
      if (statistic.event < event) {
        low = mid + 1
      } else if (statistic.event > event) {
        high = mid - 1
      } else {
        return statistic
      }
    }
    if (!create) return undefined

    const statistic: SoothStatistic = { event, count: 0 }
    context.statistics.splice(low, 0, statistic)
    context.statisticsSize += 1
    return statistic
  }

  /**
   * Returns the size of the statistics for the given context ID.
   */
  public size(id: number): number {
    return this.findContext(id)?.statisticsSize ?? 0
  }

  /**
   * Returns the count of observations for the given context ID.
   */
  public count(id: number): number {
    return this.findContext(id)?.count ?? 0
  }

  /**
   * Observes an event for the given context ID.
   */
  public observe(id: number, event: number): number {
    const context = this.findContext(id, true)

    // Handle overflow by halving the counts
    if (context.count === Number.MAX_SAFE_INTEGER) {
      context.count = 0
      for (let i = 0; i < context.statisticsSize; i++) {
        const statistic = context.statistics[i]
        statistic.count /= 2
        context.count += statistic.count
      }
    }

    const statistic = this.findStatistic(context, event, true)

    statistic.count += 1
    context.count += 1

    return statistic.count
  }

  /**
   * Selects an event based on the limit for the given context ID.
   */
  public select(id: number, limit: number): number {
    const context = this.findContext(id)
    if (!context || limit === 0 || limit > context.count) {
      return this.errorEvent
    }

    for (let i = 0; i < context.statisticsSize; i++) {
      const statistic = context.statistics[i]
      if (limit > statistic.count) {
        limit -= statistic.count
        continue
      }
      return statistic.event
    }

    return this.errorEvent
  }

  /**
   * Returns the probability distribution of events for the given context ID.
   */
  public distribution(id: number): Record<number, number> | null {
    const context = this.findContext(id)
    if (!context?.statisticsSize) return null

    const total = context.count
    return context.statistics.reduce(
      (acc, stat) => {
        acc[stat.event] = stat.count / total
        return acc
      },
      {} as Record<number, number>,
    )
  }

  /**
   * Returns the uncertainty (entropy) for the given context ID.
   */
  public uncertainty(id: number): number | null {
    const context = this.findContext(id)
    if (!context?.statisticsSize) return null

    let uncertainty = 0
    for (let i = 0; i < context.statisticsSize; i++) {
      const frequency = context.statistics[i].count / context.count
      if (frequency > 0) {
        uncertainty -= frequency * Math.log2(frequency)
      }
    }

    return uncertainty
  }

  /**
   * Returns the surprise for the given event and context ID.
   */
  public surprise(id: number, event: number): number | null {
    const context = this.findContext(id)
    if (!context?.count) {
      return null
    }

    const statistic = this.findStatistic(context, event)
    if (!statistic?.count) {
      return null
    }

    const frequency = statistic.count / context.count
    const surpriseValue = -Math.log2(frequency)

    return Object.is(surpriseValue, -0) ? 0 : surpriseValue
  }

  /**
   * Returns the frequency of the given event for the context ID.
   */
  public frequency(id: number, event: number): number {
    const context = this.findContext(id)
    if (!context?.count) {
      return 0
    }

    const statistic = this.findStatistic(context, event)
    if (!statistic?.count) {
      return 0
    }

    return statistic.count / context.count
  }
}
