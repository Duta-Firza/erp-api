/**
 * Reverse geocoding results as short Indonesian addresses (ATT-05): from the most specific part to
 * the broadest, missing parts left out:
 *
 *   "Jl. Jend. Sudirman No. 5, Karet Tengsin, Tanah Abang, Jakarta Pusat"
 *
 * Each provider names the parts differently; both are mapped to {@link AddressParts} first.
 */

/** The parts of an address, as used in the format. */
export interface AddressParts {
  readonly road: string | null;
  readonly houseNumber: string | null;
  /** The village or kelurahan (desa). */
  readonly village: string | null;
  /** The district (kecamatan). */
  readonly district: string | null;
  /** The city or regency (kota, kabupaten). */
  readonly city: string | null;
}

/** Coordinates leave the system rounded to 4 decimals (about 11 m); the cache uses the same key. */
export const GEOCODE_DECIMALS = 4;

export function roundForGeocoding(value: number): number {
  const factor = 10 ** GEOCODE_DECIMALS;
  return Math.round(value * factor) / factor;
}

/** The `geocode_cache` key of a point: both coordinates rounded to 4 decimals. */
export function geocodeKey(latitude: number, longitude: number) {
  return { latKey: roundForGeocoding(latitude), lngKey: roundForGeocoding(longitude) };
}

/** The address text, or `null` when no part is known. */
export function formatAddress(parts: AddressParts): string | null {
  const road =
    parts.road === null
      ? null
      : parts.houseNumber === null
        ? parts.road
        : `${parts.road} No. ${parts.houseNumber}`;
  const ordered = [road, parts.village, parts.district, parts.city];
  const kept: string[] = [];
  for (const part of ordered) {
    const text = part?.trim();
    if (text && !kept.some((existing) => existing.toLowerCase() === text.toLowerCase())) {
      kept.push(text);
    }
  }
  return kept.length === 0 ? null : kept.join(', ');
}

type Fields = Readonly<Record<string, unknown>>;

function first(fields: Fields, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = fields[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return null;
}

/**
 * The parts of a Geoapify result (`format=json`: an element of `results`). Indonesian places come
 * from OpenStreetMap: the kelurahan or desa is a `village`, `suburb` or `quarter`, the kecamatan a
 * `district` or `city_district`, the kota a `city` and the kabupaten a `county`.
 */
export function geoapifyParts(result: Fields): AddressParts {
  return {
    road: first(result, ['street', 'road']),
    houseNumber: first(result, ['housenumber', 'house_number']),
    village: first(result, ['village', 'suburb', 'quarter', 'neighbourhood', 'hamlet']),
    district: first(result, ['district', 'city_district', 'municipality', 'county_district']),
    city: first(result, ['city', 'town', 'county']),
  };
}

/** The parts of a Nominatim `jsonv2` reverse result (its `address` object). */
export function nominatimParts(address: Fields): AddressParts {
  return {
    road: first(address, ['road', 'pedestrian', 'footway', 'path']),
    houseNumber: first(address, ['house_number']),
    village: first(address, ['village', 'suburb', 'quarter', 'neighbourhood', 'hamlet']),
    district: first(address, ['city_district', 'district', 'municipality', 'county_district']),
    city: first(address, ['city', 'town', 'county']),
  };
}
