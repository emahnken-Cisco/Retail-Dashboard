import type { FastifyInstance } from "fastify";
import { prisma } from "../lib/prisma.js";
import { getAdminSettings } from "../lib/settings.js";
import { resolvedLocalContactFromSite } from "../lib/resolvedCircuitContact.js";
import { decryptSecretForHttp } from "../lib/cryptoVault.js";
import { buildEndpointAgentDashboardDetail } from "../lib/endpointAgentDetail.js";
import { getEndpointAgentExpanded } from "../lib/thousandEyesClient.js";
import {
  snapshotEndpointWireless,
  type WirelessEndpointCorrelation,
} from "../lib/wirelessCorrelator.js";
import { replyIfPrismaSchemaMismatch } from "../lib/prismaErrors.js";
import {
  OPENWEATHER_QUOTA_EXCEEDED_TILE,
  getOpenWeatherQuotaSnapshot,
  tryConsumeOpenWeatherCall,
} from "../lib/openWeatherQuota.js";
import { tracedFetch } from "../lib/outboundTrace.js";
import { merakiGeoFromSnapshotPayload, resolveSiteCoordinates } from "../lib/siteCoordinates.js";
import { requireAuth } from "./auth.js";
import { requireOrgAdmin, requireSiteEditor } from "../lib/rbac.js";
import { getMerakiApiKey } from "../lib/merakiVault.js";
import {
  getApplianceDhcpSubnets,
  getDeviceCameraVideoLink,
  getDeviceLossAndLatencyHistory,
  getDeviceWirelessConnectionStats,
  getDeviceWirelessRadioSettings,
  getNetworkApplianceUplinksUsageHistory,
  getNetworkApplianceVlans,
  getNetworkChannelUtilizationHistory,
  getNetworkEvents,
  getNetworkWirelessClientCountHistory,
  getNetworkWirelessSsids,
  getNetworkWirelessUsageHistory,
  type MerakiApplianceVlanRow,
  type MerakiNetworkChannelUtilizationRow,
  type MerakiNetworkEvent,
} from "../lib/merakiClient.js";
import { fetchEnterpriseTestLatencyLossSeries } from "../lib/teEnterpriseTestMetrics.js";
import {
  getTeEnterpriseMetricsFromCache,
  setTeEnterpriseMetricsCache,
  teEnterpriseMetricsCacheKey,
  type TeEnterpriseMetricsCacheEntry,
} from "../lib/teEnterpriseTestMetricsCache.js";
import {
  dhcpScopeHealthCacheKey,
  getDhcpScopeHealthFromCache,
  setDhcpScopeHealthCache,
  type DhcpScopeEntry,
  type DhcpScopeHealthCacheEntry,
} from "../lib/dhcpScopeHealthCache.js";
import {
  getWirelessHealthFromCache,
  setWirelessHealthCache,
  wirelessHealthCacheKey,
  type WirelessApBandEntry,
  type WirelessApEntry,
  type WirelessBand,
  type WirelessChannelEntry,
  type WirelessHealthCacheEntry,
  type WirelessSsidEntry,
} from "../lib/wirelessHealthCache.js";
import {
  getWirelessSsidLoadEntryAgeMs,
  getWirelessSsidLoadFromCache,
  setWirelessSsidLoadCache,
  wirelessSsidLoadCacheKey,
  type WirelessSsidLoadEntry,
} from "../lib/wirelessSsidLoadCache.js";
import {
  WIRELESS_CONNECTION_LOG_WINDOW_SECONDS,
  getWirelessConnectionLogFromCache,
  setWirelessConnectionLogCache,
  wirelessConnectionLogCacheKey,
  type WirelessConnectionLogEntry,
  type WirelessConnectionLogWindow,
} from "../lib/wirelessConnectionLogCache.js";

function isPayloadRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Slim row surfaced to the endpoint sidecar — one Meraki wireless event. */
type WirelessClientEventRow = {
  occurredAt: string;
  type: string;
  description: string | null;
  deviceSerial: string | null;
  deviceName: string | null;
  ssidName: string | null;
  ssidNumber: number | null;
};

/**
 * Pull the persisted wireless correlation for a given endpoint agent out of
 * a TE snapshot payload. Returns `null` when the snapshot pre-dates the
 * correlator feature or the agent has no entry.
 */
function pickAgentCorrelation(
  payload: Record<string, unknown>,
  agentId: string,
): WirelessEndpointCorrelation | null {
  const raw = payload.wirelessCorrelations;
  if (!isPayloadRecord(raw)) return null;
  const entry = (raw as Record<string, unknown>)[agentId];
  if (!isPayloadRecord(entry)) return null;
  // We trust the ingest job's shape but defensively coerce known fields so
  // a stale snapshot with missing keys can't crash the sidecar render.
  return entry as unknown as WirelessEndpointCorrelation;
}

/** Resolve the Meraki networkId from a snapshot payload (TE or Meraki). */
function networkIdFromMerakiSnapshot(payload: unknown): string | null {
  if (!isPayloadRecord(payload)) return null;
  const id = payload.networkId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** Convert a 12-char hex MAC into the `aa:bb:cc:dd:ee:ff` form Meraki accepts. */
function colonizeMac(mac: string): string {
  const cleaned = mac.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
  if (cleaned.length !== 12) return mac;
  return cleaned.match(/.{1,2}/g)!.join(":");
}

type SiteWeatherApiPayload = {
  summary: string;
  locationLabel: string;
  conditionMain: string;
  conditionDescription: string;
  iconCode: string | null;
  tempF: number;
  feelsLikeF: number;
  humidity: number;
  windMph: number;
};

function buildSiteWeatherPayload(json: unknown, locationLabel: string): SiteWeatherApiPayload | null {
  if (!isPayloadRecord(json)) {
    return null;
  }
  const w0 = Array.isArray(json.weather) ? json.weather[0] : undefined;
  const weather = isPayloadRecord(w0) ? w0 : null;
  const descRaw = weather && typeof weather.description === "string" ? weather.description : "";
  const desc = descRaw ? descRaw.charAt(0).toUpperCase() + descRaw.slice(1) : "";
  const mainStr = weather && typeof weather.main === "string" ? weather.main : "";
  const iconCode = weather && typeof weather.icon === "string" ? weather.icon : null;
  const main = isPayloadRecord(json.main) ? json.main : null;
  const temp = main && typeof main.temp === "number" ? main.temp : null;
  const feelsRaw = main && typeof main.feels_like === "number" ? main.feels_like : null;
  const feels = feelsRaw ?? temp ?? 0;
  const hum = main && typeof main.humidity === "number" ? main.humidity : 0;
  const windObj = isPayloadRecord(json.wind) ? json.wind : null;
  const wind = windObj && typeof windObj.speed === "number" ? windObj.speed : 0;
  if (temp == null) {
    return null;
  }
  const parts: string[] = [];
  if (desc) {
    parts.push(desc);
  }
  parts.push(`${Math.round(temp)}°F`);
  if (feels != null) {
    parts.push(`feels like ${Math.round(feels)}°F`);
  }
  parts.push(`${Math.round(hum)}% humidity`);
  parts.push(`wind ${wind < 10 ? wind.toFixed(1) : Math.round(wind)} mph`);
  const place = locationLabel.trim() ? `${locationLabel.trim()}: ` : "";
  const summary = `${place}${parts.join(" · ")}.`;
  return {
    summary,
    locationLabel: locationLabel.trim(),
    conditionMain: mainStr || "Unknown",
    conditionDescription: desc || mainStr || "—",
    iconCode,
    tempF: temp,
    feelsLikeF: feels,
    humidity: hum,
    windMph: wind,
  };
}

/** Pick a broader place name than the Current Weather `name` (often a neighborhood). Counts as one OWM call. */
async function openWeatherReverseCityLabel(
  lat: number,
  lng: number,
  apiKey: string,
): Promise<string | null> {
  const url = `https://api.openweathermap.org/geo/1.0/reverse?lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lng))}&limit=5&appid=${encodeURIComponent(apiKey)}`;
  const res = await tracedFetch(url, undefined, {
    provider: "openweather",
    note: "Geocoding reverse (city label)",
  });
  const text = await res.text();
  let arr: unknown;
  try {
    arr = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(arr) || arr.length === 0) {
    return null;
  }
  const items = arr.filter(isPayloadRecord);
  if (items.length === 0) {
    return null;
  }
  const norm = (s: string) => s.trim().toLowerCase();

  const firstName = typeof items[0].name === "string" ? items[0].name.trim() : "";
  const weatherStyleLocal = norm(firstName);

  for (let i = 1; i < items.length; i++) {
    const it = items[i];
    const n = typeof it.name === "string" ? it.name.trim() : "";
    if (!n || norm(n) === weatherStyleLocal) {
      continue;
    }
    const st = typeof it.state === "string" ? it.state.trim() : "";
    if (st) {
      return `${n}, ${st}`;
    }
    return n;
  }

  const last = items[items.length - 1];
  const ln = typeof last.name === "string" ? last.name.trim() : "";
  if (ln && norm(ln) !== weatherStyleLocal) {
    const st = typeof last.state === "string" ? last.state.trim() : "";
    return st ? `${ln}, ${st}` : ln;
  }
  return firstName || null;
}

export async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/api/dashboard/google-maps-key",
    { preHandler: requireAuth },
    async (_req, reply) => {
      const settings = await prisma.adminSettings.findUnique({ where: { id: "singleton" } });
      if (!settings?.googleMapsEnabled) {
        return reply.code(404).send({ error: "Google Maps lens disabled" });
      }
      const row = await prisma.credentialVault.findUnique({ where: { provider: "google_maps" } });
      if (!row) {
        return reply.code(404).send({ error: "Google Maps API key not configured" });
      }
      const apiKey = decryptSecretForHttp(row.encryptedValue, row.iv, row.authTag, "Google Maps API key");
      // The Maps JavaScript API needs this key in the browser. Operators must
      // restrict it by HTTP referrer and API in Google Cloud. Do not let a
      // shared cache store it.
      reply.header("Cache-Control", "no-store");
      return { apiKey };
    },
  );

  const owmTileSlugs = new Set([
    "precipitation_new",
    "clouds_new",
    "wind_new",
    "temp_new",
    "pressure_new",
  ]);

  /**
   * Proxies map tiles through this server so every OpenWeather call counts toward the daily quota (Admin).
   */
  app.get(
    "/api/dashboard/weather/openweather-tile/:slug/:z/:x/:y",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { slug, z, x, y } = req.params as { slug: string; z: string; x: string; y: string };
      if (!owmTileSlugs.has(slug)) {
        return reply.code(400).send({ error: "Invalid layer slug" });
      }
      const zi = Number.parseInt(z, 10);
      const xi = Number.parseInt(x, 10);
      const yi = Number.parseInt(y, 10);
      if (!Number.isFinite(zi) || !Number.isFinite(xi) || !Number.isFinite(yi)) {
        return reply.code(400).send({ error: "Invalid tile coordinates" });
      }
      const row = await prisma.credentialVault.findUnique({ where: { provider: "openweathermap" } });
      if (!row) {
        return reply.code(404).send({ error: "OpenWeatherMap API key not configured" });
      }
      const quota = await tryConsumeOpenWeatherCall();
      if (!quota.allowed) {
        return reply
          .header("X-Retail-OpenWeather-Quota", "exceeded")
          .header("Cache-Control", "no-store")
          .type("image/png")
          .send(OPENWEATHER_QUOTA_EXCEEDED_TILE);
      }
      const apiKey = decryptSecretForHttp(row.encryptedValue, row.iv, row.authTag, "OpenWeatherMap API key").trim();
      const url = `https://tile.openweathermap.org/map/${slug}/${zi}/${xi}/${yi}.png?appid=${encodeURIComponent(apiKey)}`;
      try {
        const res = await tracedFetch(url, { redirect: "manual" }, { provider: "openweather", note: "map tile (proxy)" });
        const buf = Buffer.from(await res.arrayBuffer());
        const ct = res.headers.get("content-type") || "image/png";
        return reply
          .header("Cache-Control", "private, max-age=300")
          .status(res.ok ? 200 : res.status)
          .type(ct)
          .send(buf);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "fetch failed";
        return reply.code(502).send({ error: msg });
      }
    },
  );

  /**
   * Fetches one map tile server-side (counts toward daily quota) for diagnostics.
   */
  app.get(
    "/api/dashboard/weather/openweather-tiles-status",
    { preHandler: requireAuth },
    async (req, reply) => {
      const q = req.query as { slug?: string };
      const slug = typeof q.slug === "string" && owmTileSlugs.has(q.slug) ? q.slug : "precipitation_new";
      const row = await prisma.credentialVault.findUnique({ where: { provider: "openweathermap" } });
      if (!row) {
        return reply.code(404).send({ error: "OpenWeatherMap API key not configured" });
      }
      const quota = await tryConsumeOpenWeatherCall();
      if (!quota.allowed) {
        return {
          ok: false,
          httpStatus: 429,
          contentType: null,
          hint:
            quota.limit <= 0
              ? "OpenWeather is disabled (daily limit set to 0 in Admin)."
              : `Daily OpenWeather call limit reached for UTC ${quota.dayUtc} (${quota.usedAfter}/${quota.limit}). Map tiles and tests also count toward this limit. Increase tomorrow or raise the cap in Admin → OpenWeather.`,
          openweatherMessage: null,
          quotaExceeded: true,
        };
      }
      const apiKey = decryptSecretForHttp(row.encryptedValue, row.iv, row.authTag, "OpenWeatherMap API key").trim();
      const url = `https://tile.openweathermap.org/map/${slug}/2/1/1.png?appid=${encodeURIComponent(apiKey)}`;
      try {
        const res = await tracedFetch(url, { redirect: "manual" }, { provider: "openweather", note: "tile probe" });
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        const ok = res.ok && ct.includes("image");
        let openweatherMessage: string | null = null;
        if (!ok) {
          const bodyText = await res.text();
          if (bodyText) {
            try {
              const j = JSON.parse(bodyText) as { message?: string };
              openweatherMessage = j.message ?? bodyText.slice(0, 200);
            } catch {
              openweatherMessage = bodyText.slice(0, 200);
            }
          }
        }
        let hint: string | undefined;
        if (res.status === 401 || res.status === 403) {
          hint =
            "OpenWeather rejected this key (401/403). Common causes: (1) key not active yet — new keys can take up to ~2 hours; (2) accidental spaces when pasting — re-save the key after this fix; (3) wrong vendor — only keys from home.openweathermap.org work; (4) requesting a paid-only product — we use Weather maps 1.0 tiles only.";
        } else if (res.status === 404) {
          hint = "Tile not found — check layer name and that your subscription includes map tiles.";
        } else if (!ok && ct.includes("json")) {
          hint =
            "OpenWeather returned JSON instead of a map image. See openweatherMessage for details.";
        } else if (!ok) {
          hint = `Unexpected response (${res.status}). Check openweathermap.org account and FAQ for error 401.`;
        }
        return { ok, httpStatus: res.status, contentType: ct || null, hint, openweatherMessage };
      } catch (e) {
        const msg = e instanceof Error ? e.message : "fetch failed";
        return { ok: false, httpStatus: 0, contentType: null, hint: msg, openweatherMessage: null };
      }
    },
  );

  /**
   * Lens and map UI flags for the main dashboard. Any authenticated user (including read-only roles)
   * needs this so the overview can load without `/api/admin/settings` (org-admin only).
   */
  app.get(
    "/api/dashboard/ui-config",
    { preHandler: requireAuth },
    async () => {
      const row = await getAdminSettings();
      const owmRow = await prisma.credentialVault.findUnique({ where: { provider: "openweathermap" } });
      return {
        lenses: row.lenses,
        googleMapsEnabled: row.googleMapsEnabled,
        openWeatherKeyConfigured: Boolean(owmRow),
      };
    },
  );

  app.get(
    "/api/dashboard/sites",
    { preHandler: requireAuth },
    async (req, reply) => {
      try {
        const sites = await prisma.site.findMany({
          orderBy: [{ displayOrder: "asc" }, { name: "asc" }],
        });

        const siteIds = sites.map((s) => s.id);
        const allCircuits =
          siteIds.length > 0 ?
            await prisma.circuit.findMany({
              where: { siteId: { in: siteIds } },
              orderBy: [{ displayOrder: "asc" }, { providerName: "asc" }],
              select: {
                id: true,
                siteId: true,
                connectivityKind: true,
                providerName: true,
                carrierCircuitId: true,
                merakiInterface: true,
                merakiApplianceSerial: true,
                isSynchronous: true,
                customSpeedLabel: true,
                siteLocalContactSlot: true,
                notes: true,
                speedPreset: {
                  select: {
                    id: true,
                    label: true,
                    downloadMbps: true,
                    uploadMbps: true,
                  },
                },
              },
            })
          : [];
        type CircuitRow = (typeof allCircuits)[number];
        const circuitsBySite = new Map<string, CircuitRow[]>();
        for (const c of allCircuits) {
          const list = circuitsBySite.get(c.siteId) ?? [];
          list.push(c);
          circuitsBySite.set(c.siteId, list);
        }

        const enriched = await Promise.all(
          sites.map(async (site) => {
            const meraki = await prisma.metricSnapshot.findFirst({
              where: { siteId: site.id, source: "meraki" },
              orderBy: { capturedAt: "desc" },
            });
            const te = await prisma.metricSnapshot.findFirst({
              where: { siteId: site.id, source: "thousandeyes" },
              orderBy: { capturedAt: "desc" },
            });
            const rawCircuits = circuitsBySite.get(site.id) ?? [];
            const siteContactPick = {
              localContactPrimaryName: site.localContactPrimaryName,
              localContactPrimaryPhone: site.localContactPrimaryPhone,
              localContactPrimaryEmail: site.localContactPrimaryEmail,
              localContactSecondaryName: site.localContactSecondaryName,
              localContactSecondaryPhone: site.localContactSecondaryPhone,
              localContactSecondaryEmail: site.localContactSecondaryEmail,
            };
            const circuits = rawCircuits.map((c) => {
              const resolved = resolvedLocalContactFromSite(siteContactPick, c.siteLocalContactSlot);
              return {
                ...c,
                localContactName: resolved.localContactName,
                localContactPhone: resolved.localContactPhone,
                localContactEmail: resolved.localContactEmail,
              };
            });
            const merakiGeo = merakiGeoFromSnapshotPayload(meraki?.payload ?? null);
            const coords = resolveSiteCoordinates({
              lat: site.lat,
              lng: site.lng,
              locationLatLngManual: site.locationLatLngManual,
              merakiPayload: meraki?.payload ?? null,
            });
            return {
              ...site,
              lat: coords.lat,
              lng: coords.lng,
              merakiLat: merakiGeo?.lat ?? null,
              merakiLng: merakiGeo?.lng ?? null,
              latestMeraki: meraki
                ? { capturedAt: meraki.capturedAt.toISOString(), payload: meraki.payload }
                : null,
              latestThousandEyes: te
                ? { capturedAt: te.capturedAt.toISOString(), payload: te.payload }
                : null,
              circuits,
            };
          }),
        );

        return { sites: enriched };
      } catch (e) {
        if (replyIfPrismaSchemaMismatch(e, reply, req.log)) {
          return;
        }
        throw e;
      }
    },
  );

  /**
   * Current conditions at the store’s lat/lng. Uses 1 quota call when `Site.city` is set; otherwise 2 (weather + reverse geocode for a city-style label).
   */
  app.get(
    "/api/dashboard/sites/:siteId/weather",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { siteId } = req.params as { siteId: string };
      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }
      const merakiSnap = await prisma.metricSnapshot.findFirst({
        where: { siteId, source: "meraki" },
        orderBy: { capturedAt: "desc" },
        select: { payload: true },
      });
      const { lat: wxLat, lng: wxLng } = resolveSiteCoordinates({
        lat: site.lat,
        lng: site.lng,
        locationLatLngManual: site.locationLatLngManual,
        merakiPayload: merakiSnap?.payload ?? null,
      });
      if (wxLat == null || wxLng == null) {
        return reply.code(400).send({
          error: "Site has no coordinates",
          hint:
            site.locationLatLngManual ?
              "Manual coordinates are enabled: set latitude and longitude on the Locations tab, or turn off manual override to use Meraki device position from the latest ingest."
            : "No Meraki device position in the latest snapshot yet. Set manual coordinates on the Locations tab (recommended), or wait for Meraki ingest.",
        });
      }
      const row = await prisma.credentialVault.findUnique({ where: { provider: "openweathermap" } });
      if (!row) {
        return reply.code(404).send({
          error: "OpenWeatherMap API key not configured",
          hint: "Add a key under API keys.",
        });
      }
      const quota = await tryConsumeOpenWeatherCall();
      if (!quota.allowed) {
        return reply.code(429).send({
          error: "OpenWeather daily limit reached",
          quotaExceeded: true,
          hint:
            quota.limit <= 0
              ? "OpenWeather is disabled (daily limit 0 in Admin)."
              : `Limit ${quota.limit} calls per UTC day (${quota.dayUtc}); used ${quota.usedAfter}. Raise the cap in Admin or try tomorrow.`,
        });
      }
      const apiKey = decryptSecretForHttp(row.encryptedValue, row.iv, row.authTag, "OpenWeatherMap API key").trim();
      const url = `https://api.openweathermap.org/data/2.5/weather?lat=${encodeURIComponent(String(wxLat))}&lon=${encodeURIComponent(String(wxLng))}&units=imperial&appid=${encodeURIComponent(apiKey)}`;
      try {
        const res = await tracedFetch(url, undefined, {
          provider: "openweather",
          note: "Current Weather 2.5 (site detail)",
        });
        const text = await res.text();
        let body: unknown;
        try {
          body = JSON.parse(text) as unknown;
        } catch {
          return reply.code(502).send({ error: "Invalid response from OpenWeather" });
        }
        if (!res.ok) {
          const msg =
            isPayloadRecord(body) && typeof body.message === "string"
              ? body.message
              : text.slice(0, 200);
          return reply.code(502).send({ error: "OpenWeather request failed", detail: msg });
        }

        const weatherLocalName =
          isPayloadRecord(body) && typeof body.name === "string" ? body.name.trim() : "";

        let locationLabel = site.city?.trim() ?? "";
        let usedReverse = false;
        if (!locationLabel) {
          const q2 = await tryConsumeOpenWeatherCall();
          if (q2.allowed) {
            try {
              const rev = await openWeatherReverseCityLabel(wxLat, wxLng, apiKey);
              if (rev) {
                locationLabel = rev;
                usedReverse = true;
              }
            } catch {
              /* fall through to weather name */
            }
          }
          if (!locationLabel) {
            locationLabel = weatherLocalName;
          }
        }

        const payload = buildSiteWeatherPayload(body, locationLabel);
        if (!payload) {
          return reply.code(502).send({ error: "Could not parse weather response" });
        }
        const snap = await getOpenWeatherQuotaSnapshot();
        return {
          summary: payload.summary,
          locationName: locationLabel || weatherLocalName || null,
          locationLabel: payload.locationLabel,
          conditionMain: payload.conditionMain,
          conditionDescription: payload.conditionDescription,
          iconCode: payload.iconCode,
          tempF: payload.tempF,
          feelsLikeF: payload.feelsLikeF,
          humidity: payload.humidity,
          windMph: payload.windMph,
          locationSource: site.city?.trim()
            ? "site"
            : usedReverse
              ? "geocode"
              : "weather_local",
          fetchedAt: new Date().toISOString(),
          quota: { dayUtc: snap.dayUtc, usedAfter: snap.callCount, limit: snap.limit },
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : "fetch failed";
        return reply.code(502).send({ error: msg });
      }
    },
  );

  app.get(
    "/api/dashboard/history/:siteId",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { siteId } = req.params as { siteId: string };
      const q = req.query as { source?: string; days?: string };
      const source = q.source ?? "meraki";
      const days = Math.min(90, Math.max(1, parseInt(q.days ?? "14", 10) || 14));
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }

      const rows = await prisma.metricSnapshot.findMany({
        where: { siteId, source, capturedAt: { gte: since } },
        orderBy: { capturedAt: "asc" },
        take: 2000,
      });

      return {
        siteId,
        source,
        points: rows.map((r) => ({
          capturedAt: r.capturedAt.toISOString(),
          payload: r.payload,
        })),
      };
    },
  );

  app.get(
    "/api/dashboard/sites/:siteId/endpoint-agents/:agentId/detail",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { siteId, agentId } = req.params as { siteId: string; agentId: string };
      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }
      const snap = await prisma.metricSnapshot.findFirst({
        where: { siteId, source: "thousandeyes" },
        orderBy: { capturedAt: "desc" },
      });
      if (!snap) {
        return reply.code(404).send({ error: "No ThousandEyes snapshot for this site" });
      }
      const payload = snap.payload;
      if (!isPayloadRecord(payload)) {
        return reply.code(403).send({ error: "Invalid snapshot payload" });
      }
      const epRaw = payload.endpointAgents;
      const epList = Array.isArray(epRaw) ? epRaw : [];
      const matchedRow = epList.find(
        (row) => isPayloadRecord(row) && String(row.id ?? "") === agentId,
      );
      if (!isPayloadRecord(matchedRow)) {
        return reply
          .code(403)
          .send({ error: "Endpoint agent is not in the latest site snapshot (run TE ingest after linking)." });
      }
      // Tier A inventory blob the ingest captured for this snapshot (serial,
      // NIC, battery, license, etc). Optional — older snapshots from before
      // the v1.3.0 ingest don't include it and we fall back to whatever the
      // live agent payload exposes.
      const snapshotInventory = isPayloadRecord(matchedRow.inventory) ? matchedRow.inventory : null;

      const row = await prisma.credentialVault.findUnique({ where: { provider: "thousandeyes" } });
      if (!row) {
        return reply.code(503).send({ error: "ThousandEyes token not configured" });
      }
      const token = decryptSecretForHttp(row.encryptedValue, row.iv, row.authTag, "ThousandEyes token");
      try {
        const admin = await getAdminSettings();
        const detail = await buildEndpointAgentDashboardDetail(token, agentId, admin.thousandEyesAid);

        // Attach the pre-computed wireless correlation for this agent (set
        // during TE ingest) plus a recent slice of Meraki wireless events
        // for the matched client MAC. The events call is best-effort and
        // tightly scoped (1h window, clientMac filter, 50 rows max) so it
        // adds at most one Meraki call per sidecar open.
        const correlation = pickAgentCorrelation(payload, agentId);
        let merakiClientEvents: WirelessClientEventRow[] = [];
        let eventsNote: string | null = null;
        if (correlation?.matchedMeraki?.serial && correlation.wirelessMac) {
          const netId = networkIdFromMerakiSnapshot(payload);
          const merakiSnap = await prisma.metricSnapshot.findFirst({
            where: { siteId, source: "meraki" },
            orderBy: { capturedAt: "desc" },
            select: { payload: true },
          });
          const resolvedNetId = netId ?? networkIdFromMerakiSnapshot(merakiSnap?.payload ?? null);
          const apiKey = await getMerakiApiKey();
          if (apiKey && resolvedNetId) {
            try {
              // `clientMac` filter expects the address with colons; Meraki
              // does the case-insensitive match internally so we don't have
              // to upper-case.
              const macColon = colonizeMac(correlation.wirelessMac);
              const page = await getNetworkEvents(apiKey, resolvedNetId, {
                productType: "wireless",
                clientMac: macColon,
                perPage: 50,
              });
              merakiClientEvents = (page.events ?? [])
                .filter((ev) => {
                  const ts = ev.occurredAt ? Date.parse(ev.occurredAt) : NaN;
                  if (Number.isNaN(ts)) return false;
                  return Date.now() - ts <= 60 * 60 * 1000;
                })
                .map((ev) => ({
                  occurredAt: String(ev.occurredAt),
                  type: String(ev.type ?? "—"),
                  description: ev.description ?? null,
                  deviceSerial: ev.deviceSerial ?? null,
                  deviceName: ev.deviceName ?? null,
                  ssidName: ev.ssidName ?? null,
                  ssidNumber: ev.ssidNumber ?? null,
                }));
            } catch (e) {
              eventsNote = e instanceof Error ? e.message.slice(0, 240) : String(e).slice(0, 240);
            }
          } else if (!apiKey) {
            eventsNote = "Meraki API key not configured";
          }
        }

        return {
          ...detail,
          wirelessCorrelation: correlation,
          merakiClientEvents,
          merakiClientEventsNote: eventsNote,
          inventory: snapshotInventory,
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        req.log.warn({ err: e, siteId, agentId }, "endpoint agent detail failed");
        return reply.code(502).send({ error: msg.slice(0, 600) });
      }
    },
  );

  /**
   * Org-admin only. Dumps the raw TE Endpoint Agent expanded payload plus
   * the slim wireless snapshot the correlator extracted (and the persisted
   * snapshot row) so you can pinpoint why an endpoint did or didn't match a
   * Meraki MR. Intended for debugging only — no UI consumes it.
   */
  app.get(
    "/api/dashboard/sites/:siteId/endpoint-agents/:agentId/wireless-debug",
    { preHandler: requireOrgAdmin },
    async (req, reply) => {
      const { siteId, agentId } = req.params as { siteId: string; agentId: string };
      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }
      const snap = await prisma.metricSnapshot.findFirst({
        where: { siteId, source: "thousandeyes" },
        orderBy: { capturedAt: "desc" },
      });
      if (!snap || !isPayloadRecord(snap.payload)) {
        return reply.code(404).send({ error: "No ThousandEyes snapshot for this site" });
      }
      const payload = snap.payload;
      const epList = Array.isArray(payload.endpointAgents) ? payload.endpointAgents : [];
      const persistedAgent = epList.find(
        (row) => isPayloadRecord(row) && String(row.id ?? "") === agentId,
      );
      if (!persistedAgent) {
        return reply.code(404).send({ error: "Endpoint not in latest snapshot" });
      }

      const credRow = await prisma.credentialVault.findUnique({
        where: { provider: "thousandeyes" },
      });
      if (!credRow) {
        return reply.code(503).send({ error: "ThousandEyes token not configured" });
      }
      const token = decryptSecretForHttp(
        credRow.encryptedValue,
        credRow.iv,
        credRow.authTag,
        "ThousandEyes token",
      );
      const admin = await getAdminSettings();
      try {
        const liveAgent = await getEndpointAgentExpanded(
          token,
          agentId,
          admin.thousandEyesAid?.trim() ? { aid: admin.thousandEyesAid.trim() } : undefined,
        );
        const liveSnapshot = snapshotEndpointWireless(liveAgent);
        return {
          agentId,
          snapshotCapturedAt: snap.capturedAt.toISOString(),
          persistedSlimAgent: persistedAgent,
          persistedCorrelation: pickAgentCorrelation(payload, agentId),
          liveRawAgent: liveAgent,
          liveExtractedSnapshot: liveSnapshot,
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return reply.code(502).send({ error: msg.slice(0, 600) });
      }
    },
  );

  /**
   * Proxies Meraki `GET /devices/{serial}/camera/videoLink` for MV cameras in the site's latest Meraki snapshot.
   * **Requirements:** Meraki API key with camera / MV read access (OAuth: `camera:config:read`), MV licensed in the org,
   * and a successful Meraki ingest after MV devices exist. `visionUrl` is usually best for embedding; direct `url` may
   * expire quickly and can be blocked by Meraki `X-Frame-Options` in some setups.
   */
  app.get(
    "/api/dashboard/sites/:siteId/meraki-cameras/:serial/video-link",
    { preHandler: requireSiteEditor },
    async (req, reply) => {
      const { siteId, serial } = req.params as { siteId: string; serial: string };
      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }
      const snap = await prisma.metricSnapshot.findFirst({
        where: { siteId, source: "meraki" },
        orderBy: { capturedAt: "desc" },
      });
      if (!snap) {
        return reply.code(404).send({ error: "No Meraki snapshot for this site" });
      }
      const payload = snap.payload;
      if (!isPayloadRecord(payload)) {
        return reply.code(403).send({ error: "Invalid snapshot payload" });
      }
      const devices = Array.isArray(payload.devices) ? payload.devices : [];
      const allowed = devices.some((d) => {
        if (!isPayloadRecord(d)) {
          return false;
        }
        const s = String(d.serial ?? "");
        const model = String(d.model ?? "").toUpperCase();
        return s === serial && model.startsWith("MV");
      });
      if (!allowed) {
        return reply
          .code(403)
          .send({ error: "Camera serial is not an MV in the latest site snapshot (run Meraki ingest)." });
      }

      const apiKey = await getMerakiApiKey();
      if (!apiKey) {
        return reply.code(503).send({ error: "Meraki API key not configured" });
      }
      try {
        const link = await getDeviceCameraVideoLink(apiKey, serial);
        const url = typeof link.url === "string" ? link.url : null;
        const visionUrl = typeof link.visionUrl === "string" ? link.visionUrl : null;
        return { url, visionUrl };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        req.log.warn({ err: e, siteId, serial }, "meraki camera video link failed");
        return reply.code(502).send({ error: msg.slice(0, 600) });
      }
    },
  );

  const UPLINK_LOSS_API = new Set(["wan1", "wan2", "wan3", "wan4", "cellular"]);

  function collectAllowedEnterpriseTestsFromTePayload(
    payload: unknown,
  ): Map<string, { type: string; testName: string }> {
    const m = new Map<string, { type: string; testName: string }>();
    if (!isPayloadRecord(payload)) {
      return m;
    }
    for (const key of ["httpTests", "agentToServerTests", "agentToAgentTests"] as const) {
      const arr = payload[key];
      if (!Array.isArray(arr)) {
        continue;
      }
      for (const t of arr) {
        if (!isPayloadRecord(t)) {
          continue;
        }
        const id = t.testId != null ? String(t.testId).trim() : "";
        if (!id) {
          continue;
        }
        m.set(id, {
          type: String(t.type ?? ""),
          testName: String(t.testName ?? ""),
        });
      }
    }
    return m;
  }

  function applianceSerialsFromMerakiSnapshotPayload(payload: unknown): Set<string> {
    const out = new Set<string>();
    if (!isPayloadRecord(payload)) {
      return out;
    }
    const wan = payload.wan;
    if (!isPayloadRecord(wan)) {
      return out;
    }
    const apps = wan.appliances;
    if (!Array.isArray(apps)) {
      return out;
    }
    for (const a of apps) {
      if (!isPayloadRecord(a)) {
        continue;
      }
      const ser = a.serial;
      if (ser != null && String(ser).trim() !== "") {
        out.add(String(ser).trim());
      }
    }
    return out;
  }

  /** Pull `{ serial, model, name }` for every wireless-capable device (MR / CW / wireless-MX) in the snapshot. */
  function wirelessDevicesFromMerakiSnapshotPayload(
    payload: unknown,
  ): Array<{ serial: string; model: string; name: string }> {
    const out: Array<{ serial: string; model: string; name: string }> = [];
    if (!isPayloadRecord(payload)) {
      return out;
    }
    const devices = payload.devices;
    if (!Array.isArray(devices)) {
      return out;
    }
    const seen = new Set<string>();
    for (const d of devices) {
      if (!isPayloadRecord(d)) {
        continue;
      }
      const model = typeof d.model === "string" ? d.model.trim() : "";
      // MR (Wave 1/2/Wi-Fi 6), CW (Catalyst Wi-Fi 6E), or wireless-capable MX (`MX<n>W`).
      const isWireless = /^MR\d/.test(model) || /^CW\d/.test(model) || /^MX\d+W(-|$)/.test(model);
      if (!isWireless) {
        continue;
      }
      const serial = typeof d.serial === "string" ? d.serial.trim() : "";
      if (!serial || seen.has(serial)) {
        continue;
      }
      seen.add(serial);
      out.push({
        serial,
        model,
        name: typeof d.name === "string" && d.name.trim() ? d.name.trim() : serial,
      });
    }
    return out;
  }

  /**
   * Proxies Meraki uplink usage + loss/latency history for charting (last 12h by default).
   * Requires Meraki scopes: sdwan:telemetry:read (usage) and dashboard:general:telemetry:read (loss/latency).
   */
  app.get(
    "/api/dashboard/sites/:siteId/uplink-history",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { siteId } = req.params as { siteId: string };
      const q = req.query as Record<string, string | undefined>;
      const serial = q.serial != null ? String(q.serial).trim() : "";
      const uplinkRaw = q.uplink != null ? String(q.uplink).trim().toLowerCase() : "";
      const targetIp = q.ip != null && String(q.ip).trim() !== "" ? String(q.ip).trim() : "8.8.8.8";
      const timespanSec = Math.min(
        31 * 24 * 3600,
        Math.max(300, Number.parseInt(String(q.timespan ?? "43200"), 10) || 43200),
      );
      /** Usage history allows 60,300,600,1800,3600,86400. Loss/latency allows only 60,600,3600,86400 (not 300). */
      const USAGE_RES = [60, 300, 600, 1800, 3600, 86400] as const;
      const LOSS_RES = [60, 600, 3600, 86400] as const;
      const resRaw = Number.parseInt(String(q.resolution ?? "300"), 10);
      const resolutionUsage = USAGE_RES.includes(resRaw as (typeof USAGE_RES)[number]) ? resRaw : 300;
      const resolutionLoss: (typeof LOSS_RES)[number] = LOSS_RES.includes(resRaw as (typeof LOSS_RES)[number])
        ? (resRaw as (typeof LOSS_RES)[number])
        : resolutionUsage === 300
          ? 600
          : resolutionUsage === 1800
            ? 3600
            : 600;

      if (!serial || !UPLINK_LOSS_API.has(uplinkRaw)) {
        return reply.code(400).send({ error: "serial and uplink (wan1|wan2|wan3|wan4|cellular) are required" });
      }
      const uplink = uplinkRaw as "wan1" | "wan2" | "wan3" | "wan4" | "cellular";

      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }
      if (!site.merakiNetworkId?.trim()) {
        return reply.code(400).send({ error: "Site has no Meraki network linked" });
      }

      const snap = await prisma.metricSnapshot.findFirst({
        where: { siteId, source: "meraki" },
        orderBy: { capturedAt: "desc" },
      });
      if (!snap?.payload) {
        return reply.code(404).send({ error: "No Meraki snapshot for this site" });
      }
      const allowedSerials = applianceSerialsFromMerakiSnapshotPayload(snap.payload);
      if (!allowedSerials.has(serial)) {
        return reply
          .code(403)
          .send({ error: "Appliance serial is not in the latest Meraki WAN snapshot for this location." });
      }

      const apiKey = await getMerakiApiKey();
      if (!apiKey) {
        return reply.code(503).send({ error: "Meraki API key not configured" });
      }

      const networkId = site.merakiNetworkId.trim();

      const [usageResult, lossResult] = await Promise.allSettled([
        getNetworkApplianceUplinksUsageHistory(apiKey, networkId, {
          timespan: timespanSec,
          resolution: resolutionUsage,
        }),
        getDeviceLossAndLatencyHistory(apiKey, serial, {
          timespan: timespanSec,
          resolution: resolutionLoss,
          uplink,
          ip: targetIp,
        }),
      ]);

      const errors: { usage?: string; lossLatency?: string } = {};
      let usageRows: Awaited<ReturnType<typeof getNetworkApplianceUplinksUsageHistory>> = [];
      if (usageResult.status === "fulfilled") {
        usageRows = usageResult.value;
      } else {
        const msg = usageResult.reason instanceof Error ? usageResult.reason.message : String(usageResult.reason);
        errors.usage = msg.slice(0, 500);
      }

      let lossRows: Awaited<ReturnType<typeof getDeviceLossAndLatencyHistory>> = [];
      if (lossResult.status === "fulfilled") {
        lossRows = lossResult.value;
      } else {
        const msg = lossResult.reason instanceof Error ? lossResult.reason.message : String(lossResult.reason);
        errors.lossLatency = msg.slice(0, 500);
      }

      function trafficMbpsForRow(row: (typeof usageRows)[0]): number | null {
        const by = row.byInterface;
        if (!Array.isArray(by)) {
          return null;
        }
        const hit = by.find((b) => String(b.interface).toLowerCase() === uplink);
        if (!hit) {
          return null;
        }
        const t0 = Date.parse(row.startTime);
        const t1 = Date.parse(row.endTime);
        const sec = Math.max(1, (t1 - t0) / 1000);
        const bytes = (Number(hit.sent) || 0) + (Number(hit.received) || 0);
        return (bytes * 8) / 1e6 / sec;
      }

      const trafficMbps = usageRows.map((row) => ({
        t: row.startTime,
        v: trafficMbpsForRow(row),
      }));

      const latencyMs = lossRows.map((row) => ({
        t: row.startTime,
        v: typeof row.latencyMs === "number" ? row.latencyMs : null,
      }));
      const lossPercent = lossRows.map((row) => ({
        t: row.startTime,
        v: typeof row.lossPercent === "number" ? row.lossPercent : null,
      }));
      const goodputKbps = lossRows.map((row) => ({
        t: row.startTime,
        v: typeof row.goodput === "number" ? row.goodput : null,
      }));

      /** Circuit outage events for carrier circuits mapped to this appliance + uplink (same window as charts). */
      const circuitRows = await prisma.circuit.findMany({
        where: {
          siteId,
          merakiInterface: { equals: uplink, mode: "insensitive" },
          OR: [{ merakiApplianceSerial: null }, { merakiApplianceSerial: "" }, { merakiApplianceSerial: serial }],
        },
        select: { id: true },
      });
      const circuitIds = circuitRows.map((c) => c.id);
      const now = new Date();
      const since = new Date(now.getTime() - timespanSec * 1000);
      let outageEvents: Array<{
        id: string;
        startedAt: string;
        endedAt: string | null;
        providerName: string;
        carrierCircuitId: string;
      }> = [];
      if (circuitIds.length > 0) {
        const evRows = await prisma.circuitOutageEvent.findMany({
          where: {
            circuitId: { in: circuitIds },
            startedAt: { lt: now },
            OR: [{ endedAt: null }, { endedAt: { gt: since } }],
          },
          orderBy: { startedAt: "asc" },
          include: {
            circuit: { select: { providerName: true, carrierCircuitId: true } },
          },
        });
        outageEvents = evRows.map((e) => ({
          id: e.id,
          startedAt: e.startedAt.toISOString(),
          endedAt: e.endedAt?.toISOString() ?? null,
          providerName: e.circuit.providerName,
          carrierCircuitId: e.circuit.carrierCircuitId,
        }));
      }

      return {
        serial,
        uplink,
        targetIp,
        timespanSeconds: timespanSec,
        resolutionSecondsUsage: resolutionUsage,
        resolutionSecondsLoss: resolutionLoss,
        trafficMbps,
        latencyMs,
        lossPercent,
        goodputKbps,
        outageEvents,
        errors: Object.keys(errors).length > 0 ? errors : undefined,
      };
    },
  );

  /**
   * ThousandEyes enterprise test time series (latency / loss) for tests that appear in the site’s latest TE ingest
   * snapshot (HTTP, agent-to-server, agent-to-agent). Uses live TE API (`GET /v7/test-results/{testId}/…`), with a
   * short in-memory TTL cache to limit repeated pagination calls. Test type drives the resource segment
   * (`http-server`, `page-load`, `api`, or `network` for agent-to-server / agent-to-agent).
   */
  app.get(
    "/api/dashboard/sites/:siteId/thousandeyes-enterprise-test-metrics",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { siteId } = req.params as { siteId: string };
      const q = req.query as Record<string, string | undefined>;
      const testId = q.testId != null ? String(q.testId).trim() : "";
      const timespanSec = Math.min(
        7 * 24 * 3600,
        Math.max(300, Number.parseInt(String(q.timespan ?? "43200"), 10) || 43200),
      );
      if (!testId) {
        return reply.code(400).send({ error: "testId is required" });
      }
      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }
      const snap = await prisma.metricSnapshot.findFirst({
        where: { siteId, source: "thousandeyes" },
        orderBy: { capturedAt: "desc" },
      });
      if (!snap?.payload) {
        return reply.code(404).send({ error: "No ThousandEyes snapshot for this site" });
      }
      const allowed = collectAllowedEnterpriseTestsFromTePayload(snap.payload);
      const meta = allowed.get(testId);
      if (!meta) {
        return reply
          .code(403)
          .send({ error: "Test is not in the latest ThousandEyes snapshot for this location (run TE ingest)." });
      }
      const admin = await getAdminSettings();
      const teAid = admin.thousandEyesAid?.trim() || null;
      const cacheKey = teEnterpriseMetricsCacheKey(siteId, testId, timespanSec, teAid);
      const cached = getTeEnterpriseMetricsFromCache(cacheKey);
      if (cached) {
        void reply.header("X-TE-Enterprise-Metrics-Cache", "HIT");
        return cached;
      }
      const row = await prisma.credentialVault.findUnique({ where: { provider: "thousandeyes" } });
      if (!row) {
        return reply.code(503).send({ error: "ThousandEyes token not configured" });
      }
      const token = decryptSecretForHttp(row.encryptedValue, row.iv, row.authTag, "ThousandEyes token");
      try {
        const series = await fetchEnterpriseTestLatencyLossSeries(token, testId, meta.type, timespanSec, {
          aid: teAid,
        });
        const body: TeEnterpriseMetricsCacheEntry = {
          testId,
          testName: meta.testName,
          testType: meta.type,
          timespanSeconds: timespanSec,
          teWindow: series.window,
          teResource: series.resource,
          latencyMs: series.latencyMs,
          lossPercent: series.lossPercent,
        };
        setTeEnterpriseMetricsCache(cacheKey, body);
        void reply.header("X-TE-Enterprise-Metrics-Cache", "MISS");
        return body;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        req.log.warn({ err: e, siteId, testId }, "thousandeyes enterprise test metrics failed");
        return reply.code(502).send({ error: msg.slice(0, 600) });
      }
    },
  );

  // ===========================================================================
  // DHCP scope health (per-VLAN usage + scope options) — sidecar API.
  // Pulls live from Meraki `/devices/{serial}/appliance/dhcp/subnets` and
  // `/networks/{id}/appliance/vlans`, joined per VLAN, with a 60s TTL cache.
  // ===========================================================================

  /** Normalize Meraki's free-form `dhcpHandling` string into the three labels the UI cards on. */
  function normalizeDhcpMode(raw: string | undefined): string {
    const v = (raw ?? "").toLowerCase();
    if (v.includes("relay")) {
      return "Relay DHCP";
    }
    if (v.includes("do not")) {
      return "Disabled";
    }
    return "Run DHCP server";
  }

  /**
   * Resolve the DNS server list Meraki will hand to DHCP clients on a VLAN.
   * The API field is overloaded across firmware versions:
   *   - Known preset keyword (`upstream_dns`, `google_dns`, `opendns`).
   *   - "custom" + a separate `dnsCustomNameservers` field (legacy).
   *   - The literal IP list, newline / comma / whitespace-separated (current).
   * We probe in that order and fall back to "upstream" only when nothing matched.
   */
  function resolveDhcpDns(vlan: MerakiApplianceVlanRow): string[] {
    const raw = (vlan.dnsNameservers ?? "").trim();
    const presetKey = raw.toLowerCase();

    if (presetKey === "google_dns" || presetKey === "google") {
      return ["8.8.8.8", "8.8.4.4"];
    }
    if (presetKey === "opendns") {
      return ["208.67.222.222", "208.67.220.220"];
    }
    if (presetKey === "upstream_dns" || presetKey === "upstream" || presetKey === "") {
      return ["upstream"];
    }

    // Legacy shape: dnsNameservers === "custom" + dnsCustomNameservers list.
    if (presetKey === "custom") {
      const cn = vlan.dnsCustomNameservers;
      const arr = Array.isArray(cn) ? cn : typeof cn === "string" ? cn.split(/[\s,]+/) : [];
      const list = arr.map((s) => String(s).trim()).filter(Boolean);
      return list.length > 0 ? list : ["—"];
    }

    // Current shape: dnsNameservers IS the literal IP list (one per line, or comma-separated).
    const ips = raw
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return ips.length > 0 ? ips : ["upstream"];
  }

  /** Map a DHCP option code to its well-known short name for the UI pill. */
  function dhcpOptionLabel(code: number): string {
    switch (code) {
      case 15:
        return "domain-name";
      case 42:
        return "ntp-servers";
      case 43:
        return "vendor-specific";
      case 66:
        return "tftp-server";
      case 119:
        return "domain-search";
      case 121:
        return "classless-static-route";
      case 150:
        return "tftp-server-list";
      default:
        return `opt-${code}`;
    }
  }

  /**
   * Per-VLAN DHCP scope usage and configuration for the latest snapshot's MX appliance(s).
   * Aggregates `/devices/{serial}/appliance/dhcp/subnets` (usage) with `/networks/{id}/appliance/vlans`
   * (mode, lease, DNS, options) and returns a single payload the sidecar can render directly.
   */
  app.get(
    "/api/dashboard/sites/:siteId/dhcp-scope-health",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { siteId } = req.params as { siteId: string };

      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }
      if (!site.merakiNetworkId?.trim()) {
        return reply.code(400).send({ error: "Site has no Meraki network linked" });
      }

      const snap = await prisma.metricSnapshot.findFirst({
        where: { siteId, source: "meraki" },
        orderBy: { capturedAt: "desc" },
      });
      if (!snap?.payload) {
        return reply.code(404).send({ error: "No Meraki snapshot for this site" });
      }
      const applianceSerials = [...applianceSerialsFromMerakiSnapshotPayload(snap.payload)];
      if (applianceSerials.length === 0) {
        return reply
          .code(404)
          .send({ error: "Latest Meraki snapshot has no MX appliance to query DHCP scopes for." });
      }

      const cacheKey = dhcpScopeHealthCacheKey(siteId);
      const cached = getDhcpScopeHealthFromCache(cacheKey);
      if (cached) {
        void reply.header("X-DHCP-Scope-Health-Cache", "HIT");
        return cached;
      }

      const apiKey = await getMerakiApiKey();
      if (!apiKey) {
        return reply.code(503).send({ error: "Meraki API key not configured" });
      }
      const networkId = site.merakiNetworkId.trim();

      // Pull VLAN config once for the network, then walk every MX in the snapshot for
      // its per-subnet usage. We tolerate per-appliance subnet errors (firmware / model
      // variations can 404) and still return whatever we collected.
      const [vlansResult, ...subnetResults] = await Promise.allSettled([
        getNetworkApplianceVlans(apiKey, networkId),
        ...applianceSerials.map((s) => getApplianceDhcpSubnets(apiKey, s)),
      ]);

      const errors: string[] = [];
      const vlans: MerakiApplianceVlanRow[] =
        vlansResult.status === "fulfilled" ? vlansResult.value : [];
      if (vlansResult.status === "rejected") {
        const msg = vlansResult.reason instanceof Error ? vlansResult.reason.message : String(vlansResult.reason);
        errors.push(`vlans: ${msg.slice(0, 200)}`);
      }

      const usageByVlan = new Map<number, { used: number; capacity: number }>();
      subnetResults.forEach((res, idx) => {
        if (res.status === "rejected") {
          const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
          errors.push(`dhcp/subnets[${applianceSerials[idx]}]: ${msg.slice(0, 160)}`);
          return;
        }
        for (const row of res.value) {
          const used = Number.isFinite(row.usedCount) ? row.usedCount : 0;
          const free = Number.isFinite(row.freeCount) ? row.freeCount : 0;
          const capacity = used + free;
          // If a VLAN spans both MXes (warm-spare HA pair) usage can appear twice;
          // we sum so we don't underreport — the network is one logical scope.
          const prior = usageByVlan.get(row.vlanId);
          if (prior) {
            usageByVlan.set(row.vlanId, {
              used: prior.used + used,
              capacity: prior.capacity + capacity,
            });
          } else {
            usageByVlan.set(row.vlanId, { used, capacity });
          }
        }
      });

      const scopes: DhcpScopeEntry[] = vlans.map((v) => {
        const usage = usageByVlan.get(v.id) ?? { used: 0, capacity: 0 };
        const utilizationPct =
          usage.capacity > 0 ? Math.round((usage.used / usage.capacity) * 1000) / 10 : null;
        const fixed = isPayloadRecord(v.fixedIpAssignments)
          ? Object.keys(v.fixedIpAssignments).length
          : 0;
        const reserved = Array.isArray(v.reservedIpRanges) ? v.reservedIpRanges.length : 0;
        const dnsServers = resolveDhcpDns(v);
        const opts = Array.isArray(v.dhcpOptions) ? v.dhcpOptions : [];
        let domainName: string | null = null;
        const extraOptions: DhcpScopeEntry["extraOptions"] = [];
        for (const o of opts) {
          const code = Number(o.code);
          if (!Number.isFinite(code)) {
            continue;
          }
          if (code === 15 && typeof o.value === "string" && o.value.trim()) {
            domainName = o.value.trim();
            continue;
          }
          extraOptions.push({
            code,
            name: dhcpOptionLabel(code),
            value: typeof o.value === "string" ? o.value : String(o.value ?? ""),
          });
        }
        return {
          vlanId: v.id,
          name: typeof v.name === "string" && v.name.trim() ? v.name.trim() : `VLAN ${v.id}`,
          subnet: typeof v.subnet === "string" ? v.subnet : "—",
          applianceIp: typeof v.applianceIp === "string" ? v.applianceIp : "—",
          used: usage.used,
          capacity: usage.capacity,
          utilizationPct,
          mode: normalizeDhcpMode(v.dhcpHandling),
          leaseTime: typeof v.dhcpLeaseTime === "string" ? v.dhcpLeaseTime : null,
          dnsServers,
          domainName,
          fixedAssignments: fixed,
          reservedRanges: reserved,
          mandatoryDhcp: Boolean(v.mandatoryDhcp?.enabled),
          extraOptions,
        };
      });

      const totalUsed = scopes.reduce((acc, s) => acc + s.used, 0);
      const totalCapacity = scopes.reduce((acc, s) => acc + s.capacity, 0);
      const totalUtilizationPct =
        totalCapacity > 0 ? Math.round((totalUsed / totalCapacity) * 1000) / 10 : null;

      const body: DhcpScopeHealthCacheEntry = {
        networkId,
        capturedAt: new Date().toISOString(),
        scopes,
        totalUsed,
        totalCapacity,
        totalUtilizationPct,
        ...(errors.length > 0 ? { note: errors.join(" | ").slice(0, 600) } : {}),
      };
      setDhcpScopeHealthCache(cacheKey, body);
      void reply.header("X-DHCP-Scope-Health-Cache", "MISS");
      return body;
    },
  );

  // ===========================================================================
  // Wireless health (per channel, per AP, per SSID) — sidecar API.
  // Aggregates radio settings + channel utilization + connection stats + usage
  // and client count, with a 60s TTL cache (this route can issue 15+ upstream
  // calls per site so the cache materially matters).
  // ===========================================================================

  /** Map UI band label to the `band` query value Meraki requires on channel-util calls. */
  function bandQueryValue(band: WirelessBand): "2.4" | "5" | "6" {
    if (band === "2.4 GHz") return "2.4";
    if (band === "5 GHz") return "5";
    return "6";
  }

  /** Extract the per-bucket "total airtime" from a flat per-band channel-util row, tolerating field-name drift. */
  function rowTotalUtilization(row: MerakiNetworkChannelUtilizationRow): number | null {
    if (typeof row.utilization === "number") return row.utilization;
    if (typeof row.utilizationTotal === "number") return row.utilizationTotal;
    if (typeof row.utilization80211 === "number" && typeof row.utilizationNon80211 === "number") {
      return row.utilization80211 + row.utilizationNon80211;
    }
    return null;
  }

  /** Average a numeric field across a channel-utilization series, ignoring null/NaN. */
  function meanOrNull(values: Array<number | null | undefined>): number | null {
    let sum = 0;
    let n = 0;
    for (const v of values) {
      if (typeof v === "number" && Number.isFinite(v)) {
        sum += v;
        n += 1;
      }
    }
    if (n === 0) {
      return null;
    }
    return Math.round((sum / n) * 10) / 10;
  }

  function bandFromRadioSettings(
    settings: Awaited<ReturnType<typeof getDeviceWirelessRadioSettings>>,
    band: WirelessBand,
  ): { channel: number | null; channelWidthMhz: number | null; txPowerDbm: number | null } {
    const slot =
      band === "2.4 GHz" ? settings.twoFourGhzSettings :
      band === "5 GHz" ? settings.fiveGhzSettings :
      settings.sixGhzSettings;
    if (!slot) {
      return { channel: null, channelWidthMhz: null, txPowerDbm: null };
    }
    return {
      channel: typeof slot.channel === "number" ? slot.channel : null,
      channelWidthMhz: typeof slot.channelWidth === "number" ? slot.channelWidth : null,
      txPowerDbm: typeof slot.targetPower === "number" ? slot.targetPower : null,
    };
  }

  /** Extract an avg client RSSI in dBm from any of the response shapes Meraki has used over time. */
  function avgRssiFromConnectionStats(
    stats: Awaited<ReturnType<typeof getDeviceWirelessConnectionStats>>,
  ): number | null {
    const direct = stats?.signalQuality?.avgRssi;
    if (typeof direct === "number" && Number.isFinite(direct)) {
      return Math.round(direct * 10) / 10;
    }
    if (Array.isArray(stats?.byBand) && stats.byBand.length > 0) {
      const vals = stats.byBand
        .map((b) => (typeof b.avgRssi === "number" && Number.isFinite(b.avgRssi) ? b.avgRssi : null))
        .filter((v): v is number => v != null);
      if (vals.length > 0) {
        return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10;
      }
    }
    return null;
  }

  app.get(
    "/api/dashboard/sites/:siteId/wireless-health",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { siteId } = req.params as { siteId: string };
      const q = req.query as Record<string, string | undefined>;

      const timespanRaw = q.timespan != null ? Number.parseInt(String(q.timespan), 10) : 3600;
      const timespanSec =
        Number.isFinite(timespanRaw) && timespanRaw >= 300 && timespanRaw <= 86_400 ? timespanRaw : 3600;
      // Per Meraki API: `channelUtilizationHistory` only accepts 600/1200/3600/14400/86400,
      // while `clientCountHistory` accepts 300/600/.... Keep them separate so we don't 400.
      const channelUtilResolution = 600;
      const clientCountResolution = 300;

      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }
      if (!site.merakiNetworkId?.trim()) {
        return reply.code(400).send({ error: "Site has no Meraki network linked" });
      }

      const snap = await prisma.metricSnapshot.findFirst({
        where: { siteId, source: "meraki" },
        orderBy: { capturedAt: "desc" },
      });
      if (!snap?.payload) {
        return reply.code(404).send({ error: "No Meraki snapshot for this site" });
      }
      const wirelessDevices = wirelessDevicesFromMerakiSnapshotPayload(snap.payload);
      if (wirelessDevices.length === 0) {
        return reply
          .code(404)
          .send({ error: "Latest Meraki snapshot has no wireless devices (MR / CW / MX-W) to query." });
      }

      const cacheKey = wirelessHealthCacheKey(siteId, timespanSec);
      const cached = getWirelessHealthFromCache(cacheKey);
      if (cached) {
        void reply.header("X-Wireless-Health-Cache", "HIT");
        return cached;
      }

      const apiKey = await getMerakiApiKey();
      if (!apiKey) {
        return reply.code(503).send({ error: "Meraki API key not configured" });
      }
      const networkId = site.merakiNetworkId.trim();

      // Load configured model capacities once; missing models fall back to 40 (safe default).
      const capacityRows = await prisma.merakiModelClientCapacity.findMany();
      const capacityByModel = new Map<string, number>(
        capacityRows.map((r) => [r.model.toUpperCase(), r.capacity]),
      );
      const capacityFor = (model: string): number => capacityByModel.get(model.toUpperCase()) ?? 40;

      const errors: string[] = [];

      // ----- per-AP Meraki calls -----
      // Strategy: first round = radio settings + connection stats + client count
      // (all per-AP, parallel). Second round = channel utilization per (AP × band),
      // because Meraki rejects deviceSerial-only requests and returns 400 unless
      // `band` is specified too. We only query bands that the AP has actually
      // configured (channel != null in radio settings), which avoids wasted calls
      // and 400s on bands the model doesn't support.
      const ALL_BANDS: WirelessBand[] = ["2.4 GHz", "5 GHz", "6 GHz"];

      const perAp = await Promise.all(
        wirelessDevices.map(async (dev) => {
          const [radioRes, statsRes, clientRes] = await Promise.allSettled([
            getDeviceWirelessRadioSettings(apiKey, dev.serial),
            getDeviceWirelessConnectionStats(apiKey, dev.serial, { timespan: timespanSec }),
            getNetworkWirelessClientCountHistory(apiKey, networkId, {
              timespan: timespanSec,
              resolution: clientCountResolution,
              deviceSerial: dev.serial,
            }),
          ]);

          if (radioRes.status === "rejected") {
            errors.push(`radio/${dev.serial}: ${String(radioRes.reason).slice(0, 120)}`);
          }
          if (statsRes.status === "rejected") {
            errors.push(`stats/${dev.serial}: ${String(statsRes.reason).slice(0, 120)}`);
          }
          if (clientRes.status === "rejected") {
            errors.push(`clientCount/${dev.serial}: ${String(clientRes.reason).slice(0, 120)}`);
          }

          const radio =
            radioRes.status === "fulfilled"
              ? radioRes.value
              : ({ serial: dev.serial } as Awaited<ReturnType<typeof getDeviceWirelessRadioSettings>>);
          const stats =
            statsRes.status === "fulfilled"
              ? statsRes.value
              : ({} as Awaited<ReturnType<typeof getDeviceWirelessConnectionStats>>);
          const counts = clientRes.status === "fulfilled" ? clientRes.value : [];

          // Decide which bands to query channel-util for.
          //
          // Heuristic: always include 2.4 + 5 GHz — every modern MR (MR3x and up)
          // supports both, so the upstream call is safe. Only include 6 GHz when
          // we have positive evidence (radio settings hint OR model suggests
          // Wi-Fi 6E/7), because asking for 6 GHz on a non-6E radio returns 400.
          //
          // The previous heuristic ("query only bands radio-settings reported
          // non-null for") broke for APs governed by an RF profile, where the
          // per-device radio-settings endpoint returns null for every channel /
          // power / width even though the AP is actively radiating. Result: no
          // channel-util calls were made and the sidecar rendered empty bands.
          const SIX_GHZ_MODELS = /^(MR|CW)(57|78|86|87)/i;
          const supportsSixGhz =
            SIX_GHZ_MODELS.test(dev.model) ||
            (() => {
              const rs6 = bandFromRadioSettings(radio, "6 GHz");
              return rs6.channel != null || rs6.channelWidthMhz != null || rs6.txPowerDbm != null;
            })();

          const configuredBands: Array<{ band: WirelessBand; rs: ReturnType<typeof bandFromRadioSettings> }> = [];
          for (const band of ALL_BANDS) {
            if (band === "6 GHz" && !supportsSixGhz) {
              continue;
            }
            const rs = bandFromRadioSettings(radio, band);
            configuredBands.push({ band, rs });
          }

          // Fan out channel-util per (AP × configured band).
          const utilResults = await Promise.allSettled(
            configuredBands.map(({ band }) =>
              getNetworkChannelUtilizationHistory(apiKey, networkId, {
                timespan: timespanSec,
                resolution: channelUtilResolution,
                deviceSerial: dev.serial,
                band: bandQueryValue(band),
              }),
            ),
          );

          const bands: WirelessApBandEntry[] = configuredBands.map(({ band, rs }, idx) => {
            const utilRes = utilResults[idx];
            if (utilRes?.status === "rejected") {
              errors.push(`util/${dev.serial}/${bandQueryValue(band)}: ${String(utilRes.reason).slice(0, 120)}`);
            }
            const series: MerakiNetworkChannelUtilizationRow[] =
              utilRes?.status === "fulfilled" ? utilRes.value : [];
            const airtimePct = meanOrNull(series.map((r) => rowTotalUtilization(r)));
            const nonWifiPct = meanOrNull(series.map((r) => r.utilizationNon80211 ?? null));
            return {
              band,
              channel: rs.channel,
              channelWidthMhz: rs.channelWidthMhz,
              airtimePct,
              nonWifiPct,
              txPowerDbm: rs.txPowerDbm,
            };
          });

          // Average client count from the time series; round to nearest int.
          const clientAvg = meanOrNull(counts.map((c) => c.clientCount));
          const clientCount = clientAvg != null ? Math.round(clientAvg) : 0;

          const ap: WirelessApEntry = {
            name: dev.name,
            model: dev.model,
            serial: dev.serial,
            clientCount,
            clientCapacity: capacityFor(dev.model),
            avgClientRssiDbm: avgRssiFromConnectionStats(stats),
            bands,
          };
          return ap;
        }),
      );

      // ----- per-channel rollup across all APs -----
      const channelAgg = new Map<
        string,
        { band: WirelessBand; channel: number; apCount: number; airtimes: number[]; nonWifis: number[] }
      >();
      for (const ap of perAp) {
        for (const band of ap.bands) {
          if (band.channel == null) {
            continue;
          }
          const key = `${band.band}\x1e${band.channel}`;
          let bucket = channelAgg.get(key);
          if (!bucket) {
            bucket = { band: band.band, channel: band.channel, apCount: 0, airtimes: [], nonWifis: [] };
            channelAgg.set(key, bucket);
          }
          bucket.apCount += 1;
          if (band.airtimePct != null) {
            bucket.airtimes.push(band.airtimePct);
          }
          if (band.nonWifiPct != null) {
            bucket.nonWifis.push(band.nonWifiPct);
          }
        }
      }
      const channels: WirelessChannelEntry[] = [...channelAgg.values()]
        .map((c) => ({
          band: c.band,
          channel: c.channel,
          apsOnChannel: c.apCount,
          avgAirtimePct: meanOrNull(c.airtimes),
          avgNonWifiPct: meanOrNull(c.nonWifis),
        }))
        .sort((a, b) => (a.band === b.band ? a.channel - b.channel : a.band.localeCompare(b.band)));

      // ----- per-SSID config (single network-scoped call returns names + flags for all 15 slots) -----
      // The previous design iterated `wireless/usageHistory?ssid=N` and `clientCountHistory?ssid=N`
      // for slots 0..14, but Meraki requires `deviceSerial` on those endpoints (passing only `ssid`
      // returns 400 "Must specify a device or network client"), and the 15-slot fan-out burned
      // through the org's rate budget. We now fetch SSID configuration in one shot and surface
      // name / auth / IP mode / band selection. True per-SSID load shares require N_APs × N_SSIDs
      // calls and will land in a follow-up with proper rate-limit handling.
      let ssids: WirelessSsidEntry[] = [];
      try {
        const ssidConfigs = await getNetworkWirelessSsids(apiKey, networkId);
        ssids = ssidConfigs
          .filter((s) => s.enabled)
          .map((s) => ({
            number: s.number,
            name:
              typeof s.name === "string" && s.name.trim()
                ? s.name.trim()
                : `SSID ${s.number}`,
            enabled: true,
            authMode: typeof s.authMode === "string" ? s.authMode : null,
            wpaEncryptionMode:
              typeof s.wpaEncryptionMode === "string" ? s.wpaEncryptionMode : null,
            ipAssignmentMode:
              typeof s.ipAssignmentMode === "string" ? s.ipAssignmentMode : null,
            bandSelection: typeof s.bandSelection === "string" ? s.bandSelection : null,
            minBitrateMbps: typeof s.minBitrate === "number" ? s.minBitrate : null,
            visible: s.visible !== false,
          }))
          .sort((a, b) => a.number - b.number);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        errors.push(`ssids: ${msg.slice(0, 200)}`);
      }

      // Server-side policy: a fan-out of 2*apsCount*enabledSsidCount Meraki calls
      // is acceptable as a single click ("load all") below this threshold.
      // Above it the UI should show per-row "Load" buttons so the user controls
      // when to spend the rate budget. Tunable without a UI redeploy.
      const bulkLoadThreshold = (() => {
        const raw = Number.parseInt(process.env.WIRELESS_SSID_LOAD_BULK_THRESHOLD ?? "20", 10);
        return Number.isFinite(raw) && raw > 0 ? raw : 20;
      })();
      const estimatedCalls = perAp.length * ssids.length * 2;
      const ssidLoadHint = {
        estimatedCalls,
        bulkLoadThreshold,
        bulkLoadRecommended: estimatedCalls > 0 && estimatedCalls <= bulkLoadThreshold,
        apsCount: perAp.length,
        enabledSsidCount: ssids.length,
      };

      const body: WirelessHealthCacheEntry = {
        networkId,
        capturedAt: new Date().toISOString(),
        timespanSeconds: timespanSec,
        channels,
        aps: perAp,
        ssids,
        ssidLoadHint,
        ...(errors.length > 0 ? { note: errors.join(" | ").slice(0, 800) } : {}),
      };
      setWirelessHealthCache(cacheKey, body);
      void reply.header("X-Wireless-Health-Cache", "MISS");
      return body;
    },
  );

  // ---------------------------------------------------------------------------
  // Per-SSID load-share endpoint — opt-in / lazy.
  //
  // Cost: 2 Meraki calls per AP (clientCountHistory + usageHistory, both scoped
  // by ssid + deviceSerial). The UI orchestrates which SSIDs to load and paces
  // requests for sites above the bulkLoadThreshold (see `ssidLoadHint`).
  //
  // Returns aggregates only — share % is computed client-side by dividing each
  // SSID's avgClients / avgKbps by the sum across all *loaded* SSIDs. That's
  // honest about partial loads ("share among loaded SSIDs", not "share of
  // network") and avoids querying full network totals for the denominator.
  // ---------------------------------------------------------------------------
  app.get(
    "/api/dashboard/sites/:siteId/wireless-health/ssid-load/:ssidNumber",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { siteId, ssidNumber: ssidNumberRaw } = req.params as {
        siteId: string;
        ssidNumber: string;
      };

      // Validate ssidNumber strictly — Meraki accepts 0–14 only and we don't want
      // arbitrary integers reaching the upstream call.
      const ssidNumberParsed = Number.parseInt(ssidNumberRaw, 10);
      if (
        !Number.isFinite(ssidNumberParsed) ||
        ssidNumberParsed < 0 ||
        ssidNumberParsed > 14 ||
        String(ssidNumberParsed) !== ssidNumberRaw.trim()
      ) {
        return reply.code(400).send({ error: "ssidNumber must be an integer 0–14" });
      }
      const ssidNumber = ssidNumberParsed;

      const q = req.query as Record<string, string | undefined>;
      const timespanRaw = q.timespan != null ? Number.parseInt(String(q.timespan), 10) : 3600;
      const timespanSec =
        Number.isFinite(timespanRaw) && timespanRaw >= 300 && timespanRaw <= 86_400 ? timespanRaw : 3600;
      const resolution = 300;

      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }
      if (!site.merakiNetworkId?.trim()) {
        return reply.code(400).send({ error: "Site has no Meraki network linked" });
      }

      const cacheKey = wirelessSsidLoadCacheKey(siteId, ssidNumber, timespanSec);
      const cached = getWirelessSsidLoadFromCache(cacheKey);
      if (cached && q.refresh !== "1") {
        const ageMs = getWirelessSsidLoadEntryAgeMs(cacheKey);
        void reply.header("X-SSID-Load-Cache", "HIT");
        if (ageMs != null) {
          void reply.header("X-SSID-Load-Age-Ms", String(ageMs));
        }
        return cached;
      }

      // Resolve SSID name from the cached wireless-health payload so we don't
      // need a second call to `/wireless/ssids`. Falls back to a synthetic name.
      const wirelessCacheKey = wirelessHealthCacheKey(siteId, timespanSec);
      const wirelessCached = getWirelessHealthFromCache(wirelessCacheKey);
      const ssidConfig = wirelessCached?.ssids.find((s) => s.number === ssidNumber);
      const ssidName = ssidConfig?.name ?? `SSID ${ssidNumber}`;
      if (wirelessCached && !ssidConfig) {
        return reply
          .code(404)
          .send({ error: `SSID ${ssidNumber} is not enabled on this network` });
      }

      const snap = await prisma.metricSnapshot.findFirst({
        where: { siteId, source: "meraki" },
        orderBy: { capturedAt: "desc" },
      });
      if (!snap?.payload) {
        return reply.code(404).send({ error: "No Meraki snapshot for this site" });
      }
      const wirelessDevices = wirelessDevicesFromMerakiSnapshotPayload(snap.payload);
      if (wirelessDevices.length === 0) {
        return reply
          .code(404)
          .send({ error: "Latest Meraki snapshot has no wireless devices to query." });
      }

      const apiKey = await getMerakiApiKey();
      if (!apiKey) {
        return reply.code(503).send({ error: "Meraki API key not configured" });
      }
      const networkId = site.merakiNetworkId.trim();

      const errors: string[] = [];

      // Fan out 2 Meraki calls per AP: counts and bytes for *this* SSID at *that* AP.
      // We parallelize per-AP since N_APs is bounded; the global per-org budget is
      // protected by the cache TTL (5 min) and the UI's pacing of which SSIDs to
      // load.
      const results = await Promise.all(
        wirelessDevices.map(async (dev) => {
          const [countsRes, usageRes] = await Promise.allSettled([
            getNetworkWirelessClientCountHistory(apiKey, networkId, {
              timespan: timespanSec,
              resolution,
              deviceSerial: dev.serial,
              ssid: ssidNumber,
            }),
            getNetworkWirelessUsageHistory(apiKey, networkId, {
              timespan: timespanSec,
              resolution,
              deviceSerial: dev.serial,
              ssid: ssidNumber,
            }),
          ]);
          if (countsRes.status === "rejected") {
            errors.push(
              `count/${dev.serial}/ssid${ssidNumber}: ${String(countsRes.reason).slice(0, 120)}`,
            );
          }
          if (usageRes.status === "rejected") {
            errors.push(
              `usage/${dev.serial}/ssid${ssidNumber}: ${String(usageRes.reason).slice(0, 120)}`,
            );
          }
          const counts = countsRes.status === "fulfilled" ? countsRes.value : [];
          const usage = usageRes.status === "fulfilled" ? usageRes.value : [];

          const avgClientsForAp = meanOrNull(counts.map((r) => r.clientCount)) ?? 0;
          const avgKbpsForAp =
            meanOrNull(usage.map((r) => r.totalKbps ?? null)) ??
            // Fallback: derive from sent + received if totalKbps isn't returned.
            meanOrNull(
              usage.map((r) => {
                const s = typeof r.sentKbps === "number" ? r.sentKbps : 0;
                const rcv = typeof r.receivedKbps === "number" ? r.receivedKbps : 0;
                return s + rcv > 0 ? s + rcv : null;
              }),
            ) ??
            0;

          return {
            ok: countsRes.status === "fulfilled" || usageRes.status === "fulfilled",
            avgClientsForAp,
            avgKbpsForAp,
          };
        }),
      );

      const apsAggregated = results.filter((r) => r.ok).length;
      const avgClients = results.reduce((acc, r) => acc + r.avgClientsForAp, 0);
      const avgKbps = results.reduce((acc, r) => acc + r.avgKbpsForAp, 0);

      const body: WirelessSsidLoadEntry = {
        ssidNumber,
        ssidName,
        avgClients: Math.round(avgClients * 10) / 10,
        avgKbps: Math.round(avgKbps * 10) / 10,
        apsAggregated,
        capturedAt: new Date().toISOString(),
        timespanSeconds: timespanSec,
        ...(errors.length > 0 ? { note: errors.join(" | ").slice(0, 400) } : {}),
      };
      setWirelessSsidLoadCache(cacheKey, body);
      void reply.header("X-SSID-Load-Cache", "MISS");
      return body;
    },
  );

  // ---------------------------------------------------------------------------
  // Per-AP wireless connection log.
  //
  // Surfaces Meraki dashboard events (association, deauth, 8021x, dhcp_no_lease,
  // etc.) for a single MR / CW access point at a site. Drives the "View log"
  // button under the Live column in the equipment table.
  //
  // Window slugs: 1h | 12h | 24h | 7d (mirrored from the admin lens default
  // `wirelessConnLogDefaultWindow`). The UI passes the active window via the
  // `window` query param; defaults to 12h here so a missing param still works.
  //
  // Cache: 30 s TTL per (site, serial, window) — short enough that operators
  // triaging an incident see fresh events on re-open, long enough to dedupe
  // double-clicks and rapid window-toggle interactions.
  // ---------------------------------------------------------------------------
  app.get(
    "/api/dashboard/sites/:siteId/wireless/:serial/connection-log",
    { preHandler: requireAuth },
    async (req, reply) => {
      const { siteId, serial } = req.params as { siteId: string; serial: string };

      // Allow-list the serial format to prevent path traversal via the param —
      // Meraki serials are 4 groups of 4 chars separated by dashes; we tolerate
      // a slightly wider range to be lenient about future SKU naming.
      const trimmedSerial = String(serial ?? "").trim().toUpperCase();
      if (!/^[A-Z0-9-]{4,32}$/.test(trimmedSerial)) {
        return reply.code(400).send({ error: "Invalid device serial" });
      }

      const q = req.query as Record<string, string | undefined>;
      const rawWindow = q.window;
      const window: WirelessConnectionLogWindow =
        rawWindow === "1h" || rawWindow === "12h" || rawWindow === "24h" || rawWindow === "7d"
          ? rawWindow
          : "12h";

      const site = await prisma.site.findUnique({ where: { id: siteId } });
      if (!site) {
        return reply.code(404).send({ error: "Site not found" });
      }
      if (!site.merakiNetworkId?.trim()) {
        return reply.code(400).send({ error: "Site has no Meraki network linked" });
      }
      const networkId = site.merakiNetworkId.trim();

      // Confirm the requested serial is genuinely a wireless device in this
      // site's latest snapshot. Prevents using this endpoint to scrape events
      // for unrelated devices across the org by guessing serials.
      const snap = await prisma.metricSnapshot.findFirst({
        where: { siteId, source: "meraki" },
        orderBy: { capturedAt: "desc" },
      });
      if (!snap?.payload) {
        return reply.code(404).send({ error: "No Meraki snapshot for this site" });
      }
      const wirelessDevices = wirelessDevicesFromMerakiSnapshotPayload(snap.payload);
      const match = wirelessDevices.find((d) => d.serial.toUpperCase() === trimmedSerial);
      if (!match) {
        return reply
          .code(404)
          .send({ error: "Serial is not a wireless device in this site's latest snapshot" });
      }

      const cacheKey = wirelessConnectionLogCacheKey(siteId, trimmedSerial, window);
      const cached = getWirelessConnectionLogFromCache(cacheKey);
      if (cached && q.refresh !== "1") {
        void reply.header("X-Wireless-Conn-Log-Cache", "HIT");
        return cached;
      }

      const apiKey = await getMerakiApiKey();
      if (!apiKey) {
        return reply.code(503).send({ error: "Meraki API key not configured" });
      }

      try {
        // Meraki events are returned newest-first; one page of 1000 covers most
        // sites for 12h, and even busy stadium MRs rarely emit > 1000 events in 24h.
        // For 7d windows on extremely chatty networks we may miss older events;
        // a follow-up could paginate using `endingBefore`/`pageEndAt` until we
        // pass `now - windowSeconds`.
        const page = await getNetworkEvents(apiKey, networkId, {
          productType: "wireless",
          deviceSerial: trimmedSerial,
          perPage: 1000,
        });

        const cutoffMs = Date.now() - WIRELESS_CONNECTION_LOG_WINDOW_SECONDS[window] * 1000;
        const eventsInWindow: MerakiNetworkEvent[] = (page.events ?? []).filter((e) => {
          const t = Date.parse(e.occurredAt);
          return Number.isFinite(t) && t >= cutoffMs;
        });

        const body: WirelessConnectionLogEntry = {
          serial: trimmedSerial,
          deviceName: match.name ?? null,
          networkId,
          window,
          windowSeconds: WIRELESS_CONNECTION_LOG_WINDOW_SECONDS[window],
          capturedAt: new Date().toISOString(),
          events: eventsInWindow,
          ...(typeof page.message === "string" && page.message.length > 0
            ? { note: page.message.slice(0, 400) }
            : {}),
        };
        setWirelessConnectionLogCache(cacheKey, body);
        void reply.header("X-Wireless-Conn-Log-Cache", "MISS");
        return body;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        req.log.warn({ err: e, siteId, serial: trimmedSerial, window }, "wireless connection log fetch failed");
        return reply.code(502).send({ error: msg.slice(0, 600) });
      }
    },
  );
}
