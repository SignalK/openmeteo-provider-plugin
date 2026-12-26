import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { OpenMeteo } from '../src/weather/openmeteo'

const POS = { latitude: 26, longitude: -79.8 }
const TIME = [1790000000, 1790003600]
const both = (value: number | null) => [value, value]

const FORECAST = {
  latitude: 26,
  longitude: -79.8,
  hourly: {
    time: TIME,
    temperature_2m: both(20),
    relative_humidity_2m: both(80),
    dew_point_2m: both(15),
    apparent_temperature: both(20),
    pressure_msl: both(1013),
    cloud_cover: both(50),
    wind_speed_10m: both(10),
    wind_direction_10m: both(90),
    wind_gusts_10m: both(15),
    precipitation: both(0),
    visibility: both(10000),
    weather_code: both(3)
  }
}

const MARINE = {
  latitude: 26.041664,
  longitude: -79.79166,
  hourly: {
    time: TIME,
    wave_height: both(1.62),
    wave_direction: both(90),
    wave_period: both(6),
    swell_wave_height: both(1),
    swell_wave_direction: both(45),
    swell_wave_period: both(8),
    ocean_current_velocity: [1.75, 1.5],
    ocean_current_direction: [180, 0]
  }
}

// A new body each time, like fetch: the plugin merges into the response.
function reply(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => structuredClone(body)
  }
}

const DAILY = {
  latitude: 26,
  longitude: -79.8,
  daily: {
    time: [1789948800],
    temperature_2m_max: [25],
    temperature_2m_min: [15],
    sunrise: [1789970000],
    sunset: [1790013000],
    uv_index_max: [5],
    weather_code: [61], // differs from the hourly codes in FORECAST
    precipitation_probability_max: [10],
    wind_speed_10m_max: [12],
    wind_direction_10m_dominant: [90],
    wind_gusts_10m_max: [18]
  }
}

describe('OpenMeteo marine data in point forecasts', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  let om: OpenMeteo

  const answerMarine = (status: number, body: unknown) =>
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('marine-api')
        ? reply(status, body)
        : reply(200, url.includes('&daily=') ? DAILY : FORECAST)
    )

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    om = new OpenMeteo({ apiKey: '', cacheTTL: 10 })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('gives the current in m/s and radians, in the direction it flows towards', async () => {
    answerMarine(200, MARINE)
    const [first, second] = await om.fetchForecasts(POS, 'point')
    expect(first.water?.surfaceCurrentSpeed).toBe(1.75)
    expect(first.water?.surfaceCurrentDirection).toBeCloseTo(Math.PI, 12)
    // 0 is a direction (north), not missing data
    expect(second.water?.surfaceCurrentSpeed).toBe(1.5)
    expect(second.water?.surfaceCurrentDirection).toBe(0)
  })

  it('asks for the current in m/s, with the waves in one marine request', async () => {
    answerMarine(200, MARINE)
    await om.fetchForecasts(POS, 'point')
    const marineUrls = fetchMock.mock.calls
      .map(([url]) => new URL(url))
      .filter((url) => url.hostname === 'marine-api.open-meteo.com')
    expect(marineUrls).toHaveLength(1)
    const query = marineUrls[0].searchParams
    // Open-Meteo gives currents in the wind speed unit, km/h by default.
    expect(query.get('wind_speed_unit')).toBe('ms')
    expect(query.get('hourly')?.split(',')).toEqual(
      expect.arrayContaining([
        'wave_height',
        'ocean_current_velocity',
        'ocean_current_direction'
      ])
    )
  })

  it('leaves the current out where the model has none, and keeps the waves', async () => {
    answerMarine(200, {
      ...MARINE,
      hourly: {
        ...MARINE.hourly,
        ocean_current_velocity: both(null),
        ocean_current_direction: both(null)
      }
    })
    const [first] = await om.fetchForecasts(POS, 'point')
    expect(first.water?.waveSignificantHeight).toBe(1.62)
    expect(first.water?.surfaceCurrentSpeed).toBeUndefined()
    expect(first.water?.surfaceCurrentDirection).toBeUndefined()
  })

  it('keeps the forecast when the marine request fails', async () => {
    answerMarine(503, { error: true, reason: 'The service is overloaded' })
    const forecasts = await om.fetchForecasts(POS, 'point')
    expect(forecasts).toHaveLength(2)
    expect(forecasts[0].wind?.speedTrue).toBe(10)
    expect(forecasts[0].water).toBeUndefined()
  })

  it('still has marine data after a daily forecast over the same hours', async () => {
    answerMarine(200, MARINE)
    await om.fetchForecasts(POS, 'daily', { maxCount: 1 })
    const [first] = await om.fetchForecasts(POS, 'point', { maxCount: 24 })
    expect(first.water?.surfaceCurrentSpeed).toBe(1.75)
  })

  it('reuses a cached point forecast for the daily symbols', async () => {
    answerMarine(200, MARINE)
    await om.fetchForecasts(POS, 'point', { maxCount: 24 }) // forecast + marine
    await om.fetchForecasts(POS, 'daily', { maxCount: 1 }) // daily only
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('shares a point forecast still being fetched with the daily symbols', async () => {
    let releaseMarine: () => void = () => undefined
    const marineReleased = new Promise<void>((resolve) => {
      releaseMarine = resolve
    })
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('marine-api')) {
        await marineReleased
        return reply(200, MARINE)
      }
      return reply(200, url.includes('&daily=') ? DAILY : FORECAST)
    })
    const point = om.fetchForecasts(POS, 'point', { maxCount: 24 })
    const daily = om.fetchForecasts(POS, 'daily', { maxCount: 1 })
    // Let the daily request get as far as it can while the point one waits.
    await new Promise((resolve) => setTimeout(resolve, 0))
    releaseMarine()
    await point
    expect((await daily)[0].description).toBe('Overcast')
    expect(fetchMock).toHaveBeenCalledTimes(3) // forecast, marine, daily
  })

  it('uses an expired point forecast for the daily symbols when the hourly request fails', async () => {
    vi.useFakeTimers()
    answerMarine(200, MARINE)
    await om.fetchForecasts(POS, 'point', { maxCount: 24 })
    vi.advanceTimersByTime(11 * 60 * 1000) // past the 10 min TTL
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('&daily=')
        ? reply(200, DAILY)
        : reply(503, { error: true, reason: 'The service is overloaded' })
    )
    const [day] = await om.fetchForecasts(POS, 'daily', { maxCount: 1 })
    expect(day.description).toBe('Overcast') // Open-Meteo's own is rain
  })
})
