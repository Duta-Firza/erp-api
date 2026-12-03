import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatAddress,
  geoapifyParts,
  geocodeKey,
  nominatimParts,
  roundForGeocoding,
} from './address-format';
import {
  GeoapifyGeocoder,
  GeocoderError,
  GeocodingUnavailableError,
  NoGeocoder,
  NominatimGeocoder,
} from './reverse-geocoder';

/**
 * Provider responses live in test/fixtures/geocoding. CI never calls a live provider. They follow
 * Geoapify's published OpenAPI specification and Nominatim's jsonv2 format; no API key was
 * available to record them, so replace them with recorded ones once the key exists.
 */
const FIXTURES = join(__dirname, '../../../test/fixtures/geocoding');
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as unknown;

/** A fetch that answers one fixture and records the request. */
function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetcher = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetcher, calls };
}

describe('the address format', () => {
  it('goes from the road to the city, leaving out missing parts and repeats', () => {
    expect(
      formatAddress({
        road: 'Jl. Jend. Sudirman',
        houseNumber: '5',
        village: 'Karet Tengsin',
        district: 'Tanah Abang',
        city: 'Jakarta Pusat',
      }),
    ).toBe('Jl. Jend. Sudirman No. 5, Karet Tengsin, Tanah Abang, Jakarta Pusat');
    expect(
      formatAddress({
        road: null,
        houseNumber: '5',
        village: 'Sukadanau',
        district: 'Bekasi',
        city: 'Bekasi',
      }),
    ).toBe('Sukadanau, Bekasi');
    expect(
      formatAddress({ road: null, houseNumber: null, village: null, district: null, city: null }),
    ).toBeNull();
  });

  it('maps Geoapify and Nominatim results', () => {
    const [jakarta] = (fixture('geoapify-reverse-jakarta.json') as { results: object[] }).results;
    expect(formatAddress(geoapifyParts(jakarta as Record<string, unknown>))).toBe(
      'Jalan Jenderal Sudirman No. 5, Karet Tengsin, Tanah Abang, Jakarta Pusat',
    );
    const [bekasi] = (fixture('geoapify-reverse-bekasi.json') as { results: object[] }).results;
    expect(formatAddress(geoapifyParts(bekasi as Record<string, unknown>))).toBe(
      'Jalan Industri Selatan, Sukadanau, Cikarang Barat, Bekasi',
    );
    const nominatim = fixture('nominatim-reverse-jakarta.json') as { address: object };
    expect(formatAddress(nominatimParts(nominatim.address as Record<string, unknown>))).toBe(
      'Jalan Jenderal Sudirman, Karet Tengsin, Tanah Abang, Jakarta Pusat',
    );
  });

  it('rounds coordinates to 4 decimals for the provider and the cache key', () => {
    expect(roundForGeocoding(-6.208849)).toBe(-6.2088);
    expect(roundForGeocoding(106.845651)).toBe(106.8457);
    expect(geocodeKey(-6.20885, 106.84565)).toEqual({ latKey: -6.2088, lngKey: 106.8457 });
  });
});

describe('the adapters', () => {
  it('Geoapify: sends only rounded coordinates, with the key in a header', async () => {
    const { fetcher, calls } = fakeFetch(200, fixture('geoapify-reverse-jakarta.json'));
    const geocoder = new GeoapifyGeocoder({ apiKey: 'secret-key', fetch: fetcher });
    expect(await geocoder.reverse(-6.20884567, 106.82161234)).toBe(
      'Jalan Jenderal Sudirman No. 5, Karet Tengsin, Tanah Abang, Jakarta Pusat',
    );
    const url = new URL(calls[0]?.url ?? '');
    expect(`${url.origin}${url.pathname}`).toBe('https://api.geoapify.com/v1/geocode/reverse');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      lat: '-6.2088',
      lon: '106.8216',
      lang: 'id',
      format: 'json',
      limit: '1',
    });
    expect(calls[0]?.url).not.toContain('secret-key');
    expect(calls[0]?.headers['x-api-key']).toBe('secret-key');
  });

  it('Geoapify: no place is null, an error status throws', async () => {
    const empty = fakeFetch(200, fixture('geoapify-reverse-empty.json'));
    expect(
      await new GeoapifyGeocoder({ apiKey: 'k', fetch: empty.fetcher }).reverse(-5.5, 125.5),
    ).toBeNull();
    const denied = fakeFetch(401, fixture('geoapify-error-401.json'));
    await expect(
      new GeoapifyGeocoder({ apiKey: 'bad', fetch: denied.fetcher }).reverse(-6.2, 106.8),
    ).rejects.toBeInstanceOf(GeocoderError);
    const failing = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await expect(
      new GeoapifyGeocoder({ apiKey: 'k', fetch: failing }).reverse(-6.2, 106.8),
    ).rejects.toBeInstanceOf(GeocoderError);
  });

  it('Nominatim: calls the self-hosted reverse endpoint in Indonesian', async () => {
    const { fetcher, calls } = fakeFetch(200, fixture('nominatim-reverse-jakarta.json'));
    const geocoder = new NominatimGeocoder({
      baseUrl: 'http://nominatim.internal:8080',
      fetch: fetcher,
    });
    expect(await geocoder.reverse(-6.20881, 106.82159)).toBe(
      'Jalan Jenderal Sudirman, Karet Tengsin, Tanah Abang, Jakarta Pusat',
    );
    const url = new URL(calls[0]?.url ?? '');
    expect(url.pathname).toBe('/reverse');
    expect(url.searchParams.get('accept-language')).toBe('id');
    expect(url.searchParams.get('lat')).toBe('-6.2088');
  });

  it('none: makes no call', async () => {
    await expect(new NoGeocoder().reverse()).rejects.toBeInstanceOf(GeocodingUnavailableError);
  });
});
