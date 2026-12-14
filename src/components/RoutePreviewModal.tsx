import React, { useEffect, useRef, useState } from 'react';
import { Map as GoogleMap, useMap, useMapsLibrary } from '@vis.gl/react-google-maps';
import { X, Navigation, Clock, AlertTriangle } from 'lucide-react';
import { CommuteEdgeInfo } from '../types/schedule';
import { DAY_NAMES_PL, TRAVEL_MODE_LABELS_PL, formatMinutes } from '../utils/time';
import {
  GMP_ATTRIBUTION_ID,
  getNextWeekdayDeparture,
  isQuotaOrFatalMapsError,
  toWarsawAddressQuery,
} from '../services/googleMapsTravel';

interface RoutePreviewModalProps {
  edge: CommuteEdgeInfo;
  hasMapsKey: boolean;
  useGoogleMaps: boolean;
  onEnableGoogleMaps: () => void;
  onClose: () => void;
}

const DEFAULT_WARSAW_CENTER = { lat: 52.212, lng: 20.985 };

const RouteOverlay: React.FC<{
  edge: CommuteEdgeInfo;
  onRouteInfo: (info: { durationText?: string; distanceText?: string; error?: string }) => void;
}> = ({ edge, onRouteInfo }) => {
  const map = useMap();
  const routesLib = useMapsLibrary('routes');
  const markerLib = useMapsLibrary('marker');

  // Store imperative Google Maps overlays in useRef (never useState)
  const polylinesRef = useRef<google.maps.Polyline[]>([]);
  const markersRef = useRef<google.maps.marker.AdvancedMarkerElement[]>([]);
  const lastFetchedKeyRef = useRef<string | null>(null);
  const inFlightRef = useRef<{
    key: string;
    promise: ReturnType<typeof google.maps.routes.Route.computeRoutes>;
  } | null>(null);
  const onRouteInfoRef = useRef(onRouteInfo);
  onRouteInfoRef.current = onRouteInfo;

  const fromBuilding = edge.fromBuilding;
  const toBuilding = edge.toBuilding;
  const travelMode = edge.travelMode;
  const day = edge.day;
  const departureMin = edge.departureMin;

  useEffect(() => {
    if (!routesLib || !markerLib || !map) {
      polylinesRef.current.forEach((p) => p.setMap(null));
      markersRef.current.forEach((m) => {
        m.map = null;
      });
      return;
    }

    const requestKey = `${fromBuilding}->${toBuilding}|${day}|${departureMin}|${travelMode}`;
    if (lastFetchedKeyRef.current === requestKey) {
      polylinesRef.current.forEach((p) => {
        if (p.getMap() !== map) p.setMap(map);
      });
      markersRef.current.forEach((m) => {
        if (m.map !== map) m.map = map;
      });
      return;
    }

    let cancelled = false;
    let activePromise: ReturnType<typeof google.maps.routes.Route.computeRoutes>;

    if (inFlightRef.current?.key === requestKey) {
      activePromise = inFlightRef.current.promise;
    } else {
      polylinesRef.current.forEach((p) => p.setMap(null));
      polylinesRef.current = [];
      markersRef.current.forEach((m) => {
        m.map = null;
      });
      markersRef.current = [];
      lastFetchedKeyRef.current = null;

      const departureDate = getNextWeekdayDeparture(day, departureMin);
      const request: google.maps.routes.ComputeRoutesRequest = {
        origin: toWarsawAddressQuery(fromBuilding),
        destination: toWarsawAddressQuery(toBuilding),
        travelMode,
        language: 'pl',
        region: 'PL',
        fields: ['path', 'legs', 'distanceMeters', 'durationMillis', 'localizedValues'],
        internalUsageAttributionIds: [GMP_ATTRIBUTION_ID],
      };

      if (travelMode === 'DRIVING') {
        request.routingPreference = 'TRAFFIC_AWARE';
        request.departureTime = departureDate;
      } else if (travelMode === 'TRANSIT') {
        request.departureTime = departureDate;
      }

      activePromise = routesLib.Route.computeRoutes(request);
      inFlightRef.current = { key: requestKey, promise: activePromise };
    }

    activePromise
      .then(({ routes }) => {
        if (cancelled) return;
        if (inFlightRef.current?.key === requestKey) {
          inFlightRef.current = null;
        }
        lastFetchedKeyRef.current = requestKey;

        const route = routes?.[0];
        if (!route) {
          onRouteInfoRef.current({ error: 'Nie znaleziono trasy między budynkami.' });
          return;
        }

        const newPolylines = route.createPolylines({
          polylineOptions: {
            strokeColor: '#1D4ED8',
            strokeOpacity: 0.9,
            strokeWeight: 5,
          },
        });
        newPolylines.forEach((p) => p.setMap(map));
        polylinesRef.current = newPolylines;

        const bounds = new google.maps.LatLngBounds();
        const leg = route.legs?.[0];
        if (leg?.startLocation) {
          const pinA = new markerLib.PinElement({
            glyphText: 'A',
            glyphColor: 'white',
            background: '#1D4ED8',
            borderColor: 'white',
          });
          const mA = new markerLib.AdvancedMarkerElement({
            map,
            position: leg.startLocation,
            content: pinA,
            title: fromBuilding,
          });
          markersRef.current.push(mA);
          bounds.extend(leg.startLocation);
        }
        if (leg?.endLocation) {
          const pinB = new markerLib.PinElement({
            glyphText: 'B',
            glyphColor: 'white',
            background: '#059669',
            borderColor: 'white',
          });
          const mB = new markerLib.AdvancedMarkerElement({
            map,
            position: leg.endLocation,
            content: pinB,
            title: toBuilding,
          });
          markersRef.current.push(mB);
          bounds.extend(leg.endLocation);
        }
        if (route.path) {
          for (const pt of route.path) {
            bounds.extend(pt);
          }
        }
        if (!bounds.isEmpty()) {
          map.fitBounds(bounds, 48);
        }

        onRouteInfoRef.current({
          durationText: route.localizedValues?.duration || undefined,
          distanceText: route.localizedValues?.distance || undefined,
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (inFlightRef.current?.key === requestKey) {
          inFlightRef.current = null;
        }
        lastFetchedKeyRef.current = requestKey;
        const { isQuota } = isQuotaOrFatalMapsError(err);
        if (isQuota) {
          window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
        }
        onRouteInfoRef.current({
          error: 'Nie udało się pobrać podglądu trasy z Google Maps.',
        });
      });

    return () => {
      cancelled = true;
    };
  }, [routesLib, markerLib, map, fromBuilding, toBuilding, travelMode, day, departureMin]);

  useEffect(() => {
    return () => {
      polylinesRef.current.forEach((p) => p.setMap(null));
      polylinesRef.current = [];
      markersRef.current.forEach((m) => {
        m.map = null;
      });
      markersRef.current = [];
    };
  }, []);

  return null;
};

export const RoutePreviewModal: React.FC<RoutePreviewModalProps> = ({
  edge,
  hasMapsKey,
  useGoogleMaps,
  onEnableGoogleMaps,
  onClose,
}) => {
  const [routeMeta, setRouteMeta] = useState<{
    durationText?: string;
    distanceText?: string;
    error?: string;
  }>({});

  const isBetaMode = edge.travelMode === 'WALKING' || edge.travelMode === 'BICYCLING';

  return (
    <div
      className="fixed inset-0 z-50 bg-zinc-950/45 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Podgląd trasy między budynkami"
    >
      <div className="bg-white border border-zinc-200 rounded-lg max-w-2xl w-full overflow-hidden shadow-xl">
        <div className="px-5 py-4 border-b border-zinc-200 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-zinc-500">
              <Navigation className="w-3.5 h-3.5 text-blue-700" />
              <span>{TRAVEL_MODE_LABELS_PL[edge.travelMode]}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {DAY_NAMES_PL[edge.day]}, wyjście ok. {formatMinutes(edge.departureMin)}
              </span>
            </div>
            <h3 className="text-sm font-semibold text-zinc-900 mt-1">
              {edge.fromBuilding} → {edge.toBuilding}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Zamknij podgląd trasy"
            className="p-1.5 text-zinc-400 hover:text-zinc-800 rounded hover:bg-zinc-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-3 bg-zinc-50 border-b border-zinc-200 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 text-zinc-800">
            <Clock className="w-3.5 h-3.5 text-zinc-500" />
            <span className="font-semibold">
              Szacowany czas przejazdu:{' '}
              {routeMeta.durationText ||
                edge.localizedDuration ||
                `${edge.durationMinutes} min`}
            </span>
            {routeMeta.distanceText && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-zinc-500">{routeMeta.distanceText}</span>
              </>
            )}
          </div>
          <span className="text-[11px] text-zinc-500">
            {edge.source === 'google_maps'
              ? 'Dane Google Maps Routes API'
              : 'Szacunek lokalny (bez połączenia z Google Maps)'}
          </span>
        </div>

        {isBetaMode && (
          <div className="px-5 py-2 bg-amber-50 border-b border-amber-200 flex items-center gap-2 text-[11px] text-amber-900">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>
              Trasy piesze i rowerowe są w wersji beta i mogą nie uwzględniać wszystkich chodników lub ścieżek rowerowych.
            </span>
          </div>
        )}

        {hasMapsKey && useGoogleMaps ? (
          <div className="relative h-80 w-full bg-zinc-100">
            <GoogleMap
              defaultCenter={DEFAULT_WARSAW_CENTER}
              defaultZoom={14}
              mapId="DEMO_MAP_ID"
              gestureHandling="greedy"
              disableDefaultUI={false}
              internalUsageAttributionIds={[GMP_ATTRIBUTION_ID]}
              className="h-full w-full"
            >
              <RouteOverlay edge={edge} onRouteInfo={setRouteMeta} />
            </GoogleMap>
          </div>
        ) : (
          <div className="p-8 text-center space-y-3 text-xs text-zinc-600">
            <p>
              {hasMapsKey
                ? 'Tryb Google Maps jest obecnie wyłączony — używany jest lokalny szacunek czasu przejścia/dojazdu między wydziałami UW.'
                : 'Brak aktywnego klucza Google Maps API — używany jest lokalny szacunek czasu przejścia/dojazdu między wydziałami UW.'}
            </p>
            {hasMapsKey && !useGoogleMaps && (
              <button
                type="button"
                onClick={onEnableGoogleMaps}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-blue-700 rounded-md hover:bg-blue-800 transition-colors cursor-pointer"
              >
                <Navigation className="w-3.5 h-3.5" />
                Włącz Google Maps i przelicz plan
              </button>
            )}
          </div>
        )}

        {routeMeta.error && (
          <div className="px-5 py-2.5 bg-red-50 border-t border-red-200 text-xs text-red-700">
            {routeMeta.error}
          </div>
        )}
      </div>
    </div>
  );
};
