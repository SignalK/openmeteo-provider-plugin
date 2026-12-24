import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { OpenMeteo } from '../src/weather/openmeteo'

const POS = { latitude: 38.98, longitude: 1.54 }

const CURRENT = {
  latitude: 39,
  longitude: 1.5,
  current: {
    time: 1790000000,
    interval: 900,
    temperature_2m: 20,
    relative_humidity_2m: 80,
    apparent_temperature: 20,
    pressure_msl: 1013,
    cloud_cover: 50,
    wind_speed_10m: 10,
    wind_direction_10m: 90,
    wind_gusts_10m: 15,
    precipitation: 0,
    weather_code: 3
  }
}

const RATE_LIMITED = {
  error: true,
  reason: 'Daily API request limit exceeded. Please try again tomorrow.'
}

function reply(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

describe('OpenMeteo request sharing and rate-limit back-off', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  let om: OpenMeteo

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-03T12:00:00Z'))
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    fetchMock = vi.fn(async () => reply(200, CURRENT))
    vi.stubGlobal('fetch', fetchMock)
    om = new OpenMeteo({ apiKey: '', cacheTTL: 10 })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('makes one upstream call for concurrent requests for the same place', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => om.fetchObservations(POS))
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(results.every((r) => r.length === 1)).toBe(true)
  })

  it('still serves later requests from the cache within the TTL', async () => {
    await om.fetchObservations(POS)
    vi.advanceTimersByTime(9 * 60 * 1000)
    await om.fetchObservations(POS)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('pauses upstream calls after a 429 instead of retrying every request', async () => {
    fetchMock.mockImplementation(async () => reply(429, RATE_LIMITED))
    await expect(om.fetchObservations(POS)).rejects.toThrow(
      'Open-Meteo request failed (429) Daily API request limit exceeded'
    )
    await expect(
      om.fetchObservations({ latitude: 10, longitude: 10 })
    ).rejects.toThrow('requests are paused')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(OpenMeteo.MIN_PAUSE_MS + 1000)
    fetchMock.mockImplementation(async () => reply(200, CURRENT))
    expect(await om.fetchObservations(POS)).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('doubles the pause on consecutive 429s, up to the maximum', async () => {
    fetchMock.mockImplementation(async () => reply(429, RATE_LIMITED))
    const request = () => expect(om.fetchObservations(POS)).rejects.toThrow()
    await request() // pause 1 min
    vi.advanceTimersByTime(OpenMeteo.MIN_PAUSE_MS + 1000)
    await request() // pause 2 min
    vi.advanceTimersByTime(OpenMeteo.MIN_PAUSE_MS + 1000)
    await request() // still paused: no call
    expect(fetchMock).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(OpenMeteo.MIN_PAUSE_MS)
    await request()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('answers with the last data for a place while upstream is paused', async () => {
    const fresh = await om.fetchObservations(POS)
    vi.advanceTimersByTime(11 * 60 * 1000) // past the 10 min TTL
    fetchMock.mockImplementation(async () => reply(429, RATE_LIMITED))
    expect(await om.fetchObservations(POS)).toEqual(fresh)
    expect(await om.fetchObservations(POS)).toEqual(fresh) // paused, from cache
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('stops using stale data after STALE_MS', async () => {
    await om.fetchObservations(POS)
    fetchMock.mockImplementation(async () => reply(429, RATE_LIMITED))
    vi.advanceTimersByTime(OpenMeteo.STALE_MS + 1000)
    await expect(om.fetchObservations(POS)).rejects.toThrow('429')
  })
})

describe('OpenMeteo failures and empty forecasts', () => {
  const HOURLY = {
    latitude: 39,
    longitude: 1.5,
    hourly: { time: [] }
  }
  const DAY = 1790035200
  const DAILY = {
    latitude: 39,
    longitude: 1.5,
    daily: {
      time: [DAY],
      weather_code: [3],
      temperature_2m_max: [20],
      temperature_2m_min: [10],
      sunrise: [DAY],
      sunset: [DAY],
      uv_index_max: [1],
      wind_speed_10m_max: [5],
      wind_gusts_10m_max: [8],
      wind_direction_10m_dominant: [90],
      precipitation_probability_max: [10]
    }
  }
  const OVERLOADED = { error: true, reason: 'The service is overloaded' }
  let om: OpenMeteo

  const answer = (respond: (url: string) => unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => respond(url))
    )

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    om = new OpenMeteo({ apiKey: '', cacheTTL: 10 })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('answers with an empty list when Open-Meteo has no data for the place', async () => {
    answer(() => reply(200, HOURLY))
    expect(await om.fetchForecasts(POS, 'point')).toEqual([])
  })

  it('throws the reason when Open-Meteo is overloaded, for every kind of request', async () => {
    answer(() => reply(503, OVERLOADED))
    const message = 'Open-Meteo request failed (503) The service is overloaded'
    await expect(om.fetchForecasts(POS, 'point')).rejects.toThrow(message)
    await expect(om.fetchForecasts(POS, 'daily')).rejects.toThrow(message)
    await expect(om.fetchObservations(POS)).rejects.toThrow(message)
  })

  it('throws when Open-Meteo cannot be reached', async () => {
    answer(() => {
      throw new TypeError('fetch failed')
    })
    await expect(om.fetchForecasts(POS, 'point')).rejects.toThrow(
      'Open-Meteo could not be reached'
    )
  })

  it('gives the status when the failure has no JSON body', async () => {
    answer(() => ({
      ok: false,
      status: 502,
      json: async () => JSON.parse('<html>')
    }))
    await expect(om.fetchObservations(POS)).rejects.toThrow(
      'Open-Meteo request failed (502)'
    )
  })

  it('asks again after a failure instead of remembering it', async () => {
    answer(() => reply(503, OVERLOADED))
    await expect(om.fetchObservations(POS)).rejects.toThrow()
    answer(() => reply(200, CURRENT))
    expect(await om.fetchObservations(POS)).toHaveLength(1)
  })

  it('keeps the forecast when only the marine request fails', async () => {
    answer((url) =>
      url.includes('marine-api') ? reply(503, OVERLOADED) : reply(200, HOURLY)
    )
    expect(await om.fetchForecasts(POS, 'point')).toEqual([])
  })

  it('keeps the daily forecast when only the hourly request for its symbols fails', async () => {
    answer((url) =>
      url.includes('&daily=') ? reply(200, DAILY) : reply(503, OVERLOADED)
    )
    expect(await om.fetchForecasts(POS, 'daily')).toHaveLength(1)
  })
})
