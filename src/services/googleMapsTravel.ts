import {
  CommuteDurationMap,
  CommuteEdgeInfo,
  CourseData,
  DayIndex,
  TravelModeOption,
} from '../types/schedule';
import { frequenciesOverlap } from '../utils/time';

export const GMP_ATTRIBUTION_ID = 'gmp_mcp_codeassist_v1_aistudio';

export interface CommuteTransitionQuery {
  key: string;
  fromBuilding: string;
  toBuilding: string;
  day: DayIndex;
  departureMin: number;
  travelMode: TravelModeOption;
}

export function normalizeBuildingName(raw?: string): string {
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ').trim();
}

export function getDepartureBucketMin(endMin: number): number {
  // Bucket into 30-minute intervals so nearby class end times share exact time-of-day queries
  return Math.round(endMin / 30) * 30;
}

export function makeCommuteKey(
  fromBuilding: string,
  toBuilding: string,
  day: DayIndex,
  departureMin: number,
  travelMode: TravelModeOption
): string {
  const bucket = getDepartureBucketMin(departureMin);
  return `${normalizeBuildingName(fromBuilding)}->${normalizeBuildingName(toBuilding)}|d${day}|m${bucket}|${travelMode}`;
}

export function toWarsawAddressQuery(buildingName: string): string {
  const cleaned = normalizeBuildingName(buildingName);
  if (!cleaned) return 'Uniwersytet Warszawski, Warszawa, Polska';
  const hasStreetHint =
    /\d/.test(cleaned) ||
    cleaned.toLowerCase().includes('pasteura') ||
    cleaned.toLowerCase().includes('banacha') ||
    cleaned.toLowerCase().includes('krakowskie') ||
    cleaned.toLowerCase().includes('żwirki') ||
    cleaned.toLowerCase().includes('dobra') ||
    cleaned.toLowerCase().includes('hoża') ||
    cleaned.toLowerCase().includes('smyczkowa') ||
    cleaned.toLowerCase().includes('karowa') ||
    cleaned.toLowerCase().includes('szturmowa');
  if (cleaned.toLowerCase().includes('warszawa')) {
    return cleaned;
  }
  if (hasStreetHint) {
    return `${cleaned}, Warszawa, Polska`;
  }
  return `${cleaned}, Uniwersytet Warszawski, Warszawa, Polska`;
}

export function getNextWeekdayDeparture(day: DayIndex, minutesFromMidnight: number): Date {
  // Compute next upcoming matching weekday (at least 1 day ahead so departureTime > now)
  const targetJsDay = day === 5 ? 6 : day + 1; // 0=Mon->1 ... 5=Sat->6
  const now = new Date();
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const currentJsDay = base.getDay();
  let diff = (targetJsDay - currentJsDay + 7) % 7;
  if (diff === 0) diff = 7;
  base.setDate(base.getDate() + diff);
  const h = Math.floor(minutesFromMidnight / 60);
  const m = minutesFromMidnight % 60;
  base.setHours(h, m, 0, 0);
  return base;
}

interface UwAnchor {
  keywords: string[];
  lat: number;
  lng: number;
  zone: string;
}

const UW_LOCATION_ANCHORS: UwAnchor[] = [
  // Kampus Ochota
  {
    keywords: ['pasteura 1', 'wydziału chemii', 'wydzial chemii', 'chemii'],
    lat: 52.2121,
    lng: 20.9854,
    zone: 'ochota_pasteura',
  },
  {
    keywords: ['pasteura 5', 'cent ii', 'wydziału fizyki', 'w.fizyki', 'fizyki'],
    lat: 52.2111,
    lng: 20.9829,
    zone: 'ochota_pasteura',
  },
  {
    keywords: ['banacha 2', 'mimuw', 'matematyki', 'informatyki', 'biologii', 'miecznikowa', 'cent i', 'nowych technologii'],
    lat: 52.2116,
    lng: 20.9812,
    zone: 'ochota_banacha',
  },
  {
    keywords: ['żwirki i wigury', 'zwirki i wigury', 'geologii', 'cnbch'],
    lat: 52.2089,
    lng: 20.9877,
    zone: 'ochota_zwirki',
  },
  {
    keywords: ['pawińskiego', 'pawinskiego', 'dickensa'],
    lat: 52.2086,
    lng: 20.9765,
    zone: 'ochota_pawinskiego',
  },
  // Kampus Główny i Śródmieście / Powiśle
  {
    keywords: ['krakowskie przedmieście', 'auditorium maximum', 'obozna', 'oboźna', 'karowa', 'sewerynów', 'prawa i administracji', 'iuridicum', 'kazimierzowski', 'stary buw', 'historyczny', 'polonistyki', 'filozofii', 'socjologii', 'archeologii'],
    lat: 52.2403,
    lng: 21.0188,
    zone: 'kampus_glowny',
  },
  {
    keywords: ['dobra 55', 'dobra 56', 'dobra ', 'neofilologii', 'neofilologia', 'lingwistyki', 'buw', 'biblioteka uniwersytecka', 'lipowa 4', 'bednarska', 'browarna', 'tamka', 'wybrzeże kościuszkowskie'],
    lat: 52.2423,
    lng: 21.0247,
    zone: 'powisle_dobra',
  },
  {
    keywords: ['nowy świat', 'nowy swiat', 'świętokrzyska', 'swietokrzyska', 'kredytowa', 'górnośląska'],
    lat: 52.2355,
    lng: 21.0181,
    zone: 'srodmiescie_nowyswiat',
  },
  {
    keywords: ['hoża', 'hoza', 'mokotowska', 'żurawia', 'zurawia', 'krucza', 'artes liberales'],
    lat: 52.2248,
    lng: 21.0124,
    zone: 'srodmiescie_hoza',
  },
  {
    keywords: ['długa', 'dluga', 'nauk ekonomicznych', 'wne'],
    lat: 52.2478,
    lng: 21.0033,
    zone: 'muranow_dluga',
  },
  {
    keywords: ['stawki', 'psychologii'],
    lat: 52.2547,
    lng: 20.9927,
    zone: 'muranow_stawki',
  },
  {
    keywords: ['solec'],
    lat: 52.2345,
    lng: 21.0332,
    zone: 'powisle_solec',
  },
  {
    keywords: ['prosta'],
    lat: 52.2314,
    lng: 20.9854,
    zone: 'wola_prosta',
  },
  // Kampus Służew / Mokotów
  {
    keywords: ['szturmowa', 'zarządzania', 'zarzadzania'],
    lat: 52.1743,
    lng: 21.0185,
    zone: 'sluzew_szturmowa',
  },
  {
    keywords: ['smyczkowa', 'stosowanych nauk społecznych'],
    lat: 52.1778,
    lng: 21.0235,
    zone: 'sluzew_smyczkowa',
  },
  {
    keywords: ['kielecka'],
    lat: 52.2036,
    lng: 21.0046,
    zone: 'mokotow_kielecka',
  },
  {
    keywords: ['tarczyńska', 'tarczynska'],
    lat: 52.2225,
    lng: 20.9858,
    zone: 'ochota_tarczynska',
  },
];

function matchUwAnchor(buildingName: string): UwAnchor | null {
  const lower = buildingName.toLowerCase();
  for (const anchor of UW_LOCATION_ANCHORS) {
    if (anchor.keywords.some((kw) => lower.includes(kw))) {
      return anchor;
    }
  }
  return null;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function estimateHeuristicTravelMinutes(
  fromBuilding?: string,
  toBuilding?: string,
  travelMode: TravelModeOption = 'TRANSIT'
): number {
  const normA = normalizeBuildingName(fromBuilding);
  const normB = normalizeBuildingName(toBuilding);
  if (!normA || !normB) return 0;
  if (normA.toLowerCase() === normB.toLowerCase()) return 0;

  const anchorA = matchUwAnchor(normA);
  const anchorB = matchUwAnchor(normB);

  // Fallback average inter-campus Warsaw distance (~2.8 km) when one or both buildings aren't in known UW anchors
  const distKm =
    anchorA && anchorB
      ? haversineKm(anchorA.lat, anchorA.lng, anchorB.lat, anchorB.lng)
      : 2.8;

  if (anchorA && anchorB && distKm < 0.08) {
    return travelMode === 'DRIVING' ? 5 : 3;
  }

  // Walking time (~4.8 km/h = 12.5 min/km on street grid * 1.22 + 2 min exit/entry inside building)
  const walkMinutes = Math.max(4, Math.round(2 + distKm * 1.22 * 12.5));

  if (travelMode === 'WALKING') {
    return walkMinutes;
  }

  if (travelMode === 'BICYCLING') {
    const bikeMinutes = Math.max(3, Math.round(3 + distKm * 1.18 * 3.6));
    return Math.min(walkMinutes, bikeMinutes);
  }

  if (travelMode === 'DRIVING') {
    if (distKm < 0.35) return 5;
    return Math.max(6, Math.round(6 + distKm * 1.25 * 2.6));
  }

  // TRANSIT: below ~750 m students walk directly instead of waiting for a bus/tram
  if (distKm <= 0.75) {
    return walkMinutes;
  }

  // Warsaw ZTM transit: walk to stop + average wait + ride (~3.55 min/km) + walk from stop
  const stopAndWaitOverhead = distKm > 3.5 ? 10 : 8;
  const transitMinutes = Math.round(stopAndWaitOverhead + distKm * 3.55);
  return Math.min(walkMinutes, Math.max(9, transitMinutes));
}

export function collectRelevantCommuteTransitions(
  courses: CourseData[],
  travelMode: TravelModeOption
): CommuteTransitionQuery[] {
  const byKey = new Map<string, CommuteTransitionQuery>();

  for (let i = 0; i < courses.length; i++) {
    for (let j = 0; j < courses.length; j++) {
      if (i === j) continue;
      for (const u1 of courses[i].units) {
        for (const u2 of courses[j].units) {
          for (const g1 of u1.groups) {
            for (const g2 of u2.groups) {
              for (const m1 of g1.meetings) {
                for (const m2 of g2.meetings) {
                  if (m1.day !== m2.day) continue;
                  if (!frequenciesOverlap(m1.frequency, m2.frequency)) continue;
                  // Look at sequential transitions where m1 ends before m2 starts (within 150 min window)
                  if (m2.startMin < m1.endMin || m2.startMin - m1.endMin > 150) continue;

                  const b1 = normalizeBuildingName(m1.building);
                  const b2 = normalizeBuildingName(m2.building);
                  if (!b1 || !b2 || b1 === b2) continue;

                  const bucket = getDepartureBucketMin(m1.endMin);
                  const key = makeCommuteKey(b1, b2, m1.day, bucket, travelMode);
                  if (!byKey.has(key)) {
                    byKey.set(key, {
                      key,
                      fromBuilding: b1,
                      toBuilding: b2,
                      day: m1.day,
                      departureMin: bucket,
                      travelMode,
                    });
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // Cap batch size to safeguard Demo Key daily quota (100 req/day)
  return Array.from(byKey.values()).slice(0, 18);
}

export function buildHeuristicCommuteMap(
  queries: CommuteTransitionQuery[]
): CommuteDurationMap {
  const map: CommuteDurationMap = {};
  for (const q of queries) {
    map[q.key] = {
      key: q.key,
      fromBuilding: q.fromBuilding,
      toBuilding: q.toBuilding,
      day: q.day,
      departureMin: q.departureMin,
      durationMinutes: estimateHeuristicTravelMinutes(
        q.fromBuilding,
        q.toBuilding,
        q.travelMode
      ),
      travelMode: q.travelMode,
      source: 'heuristic',
    };
  }
  return map;
}

export function isQuotaOrFatalMapsError(err: unknown): {
  isQuota: boolean;
  isFatalClientError: boolean;
} {
  const text = String(err instanceof Error ? `${err.name} ${err.message}` : err).toUpperCase();
  const isQuota =
    text.includes('429') ||
    text.includes('RESOURCE_EXHAUSTED') ||
    text.includes('OVER_QUERY_LIMIT') ||
    text.includes('QUOTA');
  const isFatalClientError =
    isQuota ||
    text.includes('403') ||
    text.includes('400') ||
    text.includes('PERMISSION_DENIED') ||
    text.includes('INVALID_ARGUMENT') ||
    text.includes('REQUEST_DENIED');
  return { isQuota, isFatalClientError };
}

export async function fetchSingleRouteTravelTime(
  routesLib: google.maps.RoutesLibrary,
  query: CommuteTransitionQuery
): Promise<CommuteEdgeInfo> {
  const departureDate = getNextWeekdayDeparture(query.day, query.departureMin);
  const request: google.maps.routes.ComputeRoutesRequest = {
    origin: toWarsawAddressQuery(query.fromBuilding),
    destination: toWarsawAddressQuery(query.toBuilding),
    travelMode: query.travelMode,
    language: 'pl',
    region: 'PL',
    fields: ['durationMillis', 'distanceMeters', 'localizedValues'],
    internalUsageAttributionIds: [GMP_ATTRIBUTION_ID],
  };

  if (query.travelMode === 'DRIVING') {
    request.routingPreference = 'TRAFFIC_AWARE';
    request.departureTime = departureDate;
  } else if (query.travelMode === 'TRANSIT') {
    request.departureTime = departureDate;
  }

  const { routes } = await routesLib.Route.computeRoutes(request);
  const primary = routes?.[0];
  if (!primary || typeof primary.durationMillis !== 'number') {
    return {
      key: query.key,
      fromBuilding: query.fromBuilding,
      toBuilding: query.toBuilding,
      day: query.day,
      departureMin: query.departureMin,
      durationMinutes: estimateHeuristicTravelMinutes(
        query.fromBuilding,
        query.toBuilding,
        query.travelMode
      ),
      travelMode: query.travelMode,
      source: 'heuristic',
    };
  }

  const durationMinutes = Math.max(1, Math.ceil(primary.durationMillis / 60000));
  return {
    key: query.key,
    fromBuilding: query.fromBuilding,
    toBuilding: query.toBuilding,
    day: query.day,
    departureMin: query.departureMin,
    durationMinutes,
    distanceMeters: primary.distanceMeters,
    localizedDuration: primary.localizedValues?.duration || undefined,
    travelMode: query.travelMode,
    source: 'google_maps',
  };
}
