import type { AppEnv } from '../../config/env';
import { formatAddress, geoapifyParts, nominatimParts, roundForGeocoding } from './address-format';

export type GeocoderProvider = 'geoapify' | 'nominatim' | 'none';

/** The `ReverseGeocoder` of the process, from `GEOCODER_PROVIDER` (ADR 0012). */
export const REVERSE_GEOCODER = Symbol('REVERSE_GEOCODER');

/** No provider is configured (`none`): nothing is sent, addresses stay empty. */
export class GeocodingUnavailableError extends Error {
  override readonly name = 'GeocodingUnavailableError';

  constructor() {
    super('No reverse geocoding provider is configured');
  }
}

/** The provider failed (network, timeout, status). The job retries; the endpoint answers `503`. */
export class GeocoderError extends Error {
  override readonly name = 'GeocoderError';
}

/**
 * Turns coordinates into a short Indonesian address (ATT-05). Only the coordinates leave the
 * system, rounded to 4 decimals: no name, ID, company or time.
 */
export interface ReverseGeocoder {
  readonly provider: GeocoderProvider;
  /** The address, or `null` when the provider knows no place there. */
  reverse(latitude: number, longitude: number): Promise<string | null>;
}

type Fetch = typeof fetch;

const TIMEOUT_MS = 10_000;

/** Geoapify's reverse geocoding API, `format=json` and `lang=id`, with the key in a header. */
export class GeoapifyGeocoder implements ReverseGeocoder {
  readonly provider = 'geoapify' as const;

  constructor(private readonly options: { apiKey: string; baseUrl?: string; fetch?: Fetch }) {}

  async reverse(latitude: number, longitude: number): Promise<string | null> {
    const url = new URL(
      'geocode/reverse',
      withSlash(this.options.baseUrl ?? 'https://api.geoapify.com/v1/'),
    );
    url.search = new URLSearchParams({
      lat: String(roundForGeocoding(latitude)),
      lon: String(roundForGeocoding(longitude)),
      lang: 'id',
      format: 'json',
      limit: '1',
    }).toString();
    const body = await getJson(this.options.fetch ?? fetch, url, {
      'x-api-key': this.options.apiKey,
    });
    const results = isRecord(body) && Array.isArray(body.results) ? body.results : [];
    const [first] = results;
    return isRecord(first) ? formatAddress(geoapifyParts(first)) : null;
  }
}

/** A self-hosted Nominatim's `/reverse` (`format=jsonv2`, Indonesian). Never the public one. */
export class NominatimGeocoder implements ReverseGeocoder {
  readonly provider = 'nominatim' as const;

  constructor(private readonly options: { baseUrl: string; fetch?: Fetch }) {}

  async reverse(latitude: number, longitude: number): Promise<string | null> {
    const url = new URL('reverse', withSlash(this.options.baseUrl));
    url.search = new URLSearchParams({
      lat: String(roundForGeocoding(latitude)),
      lon: String(roundForGeocoding(longitude)),
      format: 'jsonv2',
      addressdetails: '1',
      'accept-language': 'id',
    }).toString();
    const body = await getJson(this.options.fetch ?? fetch, url, {});
    return isRecord(body) && isRecord(body.address)
      ? formatAddress(nominatimParts(body.address))
      : null;
  }
}

/** `none`: development and CI without a key. */
export class NoGeocoder implements ReverseGeocoder {
  readonly provider = 'none' as const;

  async reverse(): Promise<string | null> {
    throw new GeocodingUnavailableError();
  }
}

/** The adapter configured by the environment. */
export function reverseGeocoderFor(env: AppEnv): ReverseGeocoder {
  switch (env.GEOCODER_PROVIDER) {
    case 'geoapify':
      return new GeoapifyGeocoder({
        apiKey: env.GEOCODER_API_KEY ?? '',
        ...(env.GEOCODER_URL === undefined ? {} : { baseUrl: env.GEOCODER_URL }),
      });
    case 'nominatim':
      return new NominatimGeocoder({ baseUrl: env.GEOCODER_URL ?? '' });
    default:
      return new NoGeocoder();
  }
}

async function getJson(
  fetcher: Fetch,
  url: URL,
  headers: Record<string, string>,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { accept: 'application/json', 'user-agent': 'erp-api', ...headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new GeocoderError(
      `The geocoding request failed: ${error instanceof Error ? error.name : 'unknown error'}`,
    );
  }
  if (!response.ok) {
    throw new GeocoderError(`The geocoding provider answered ${response.status}`);
  }
  try {
    return await response.json();
  } catch {
    throw new GeocoderError('The geocoding provider answered with invalid JSON');
  }
}

function withSlash(base: string): string {
  return base.endsWith('/') ? base : `${base}/`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
