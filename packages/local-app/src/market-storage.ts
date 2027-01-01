import type { MarketplaceFetch } from "@traice/marketplace-client";

import { traicerEndpoint } from "./device-connection";
import type { Identity } from "./host";
import { StorageProblem, type ManagedStorageDetails } from "./storage-details";

const CONNECTION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u;
const ENDPOINT = /^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/u;
const unavailable = "Traice Market didn’t return a valid bucket choice. Check again in a moment. You don’t need to create another bucket.";
export const NOT_CONFIGURED = "Cloudflare sign-in is unavailable on Traice Market. Check again later or use your own R2 access key.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const readConnection = (value: unknown): ManagedStorageDetails | null => {
  if (value === null) return null;
  if (
    !isRecord(value) || typeof value.id !== "string" || !CONNECTION_ID.test(value.id)
    || typeof value.bucket !== "string" || !BUCKET.test(value.bucket)
    || typeof value.endpoint !== "string" || !ENDPOINT.test(value.endpoint)
    || value.region !== "auto"
  ) throw new StorageProblem(unavailable);
  return { bucket: value.bucket, connectionId: value.id, endpoint: value.endpoint, region: value.region };
};

export const readMarketStorage = async (
  identity: Identity | undefined,
  request: MarketplaceFetch = (input) => fetch(input)
) => {
  const credential = identity?.secrets.marketplaceCredential;
  if (!identity || !credential) throw new StorageProblem("Sign in to Traice Market first.");
  const apiBaseUrl = identity.settings.marketplace.apiBaseUrl;
  const response = await request(new Request(traicerEndpoint(apiBaseUrl, "/r2/connection"), {
    headers: { authorization: `Bearer ${credential}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  })).catch(() => undefined);
  if (!response) throw new StorageProblem("Traicer couldn’t reach Traice Market. Check your internet connection, then check again.");
  if (response.status === 401) throw new StorageProblem("Traice Market couldn’t verify this computer. Sign in to Traice Market again.");
  if (response.status === 403) throw new StorageProblem("This computer doesn’t have access to the bucket selection. Check your device access in Traice Market.");
  if (response.status === 404) throw new StorageProblem(NOT_CONFIGURED);
  if (response.status === 429) throw new StorageProblem("Traice Market received too many requests. Wait a minute before checking again.");
  if (!response.ok) throw new StorageProblem("Traice Market couldn’t look up your bucket. Wait a moment, then check again.");
  const body: unknown = await response.json().catch(() => null);
  if (!isRecord(body) || body.success !== true || !isRecord(body.data)) throw new StorageProblem(unavailable);
  const { configured, pickerUrl, connection } = body.data;
  if (typeof configured !== "boolean") throw new StorageProblem(unavailable);
  const url = typeof pickerUrl === "string" ? URL.parse(pickerUrl) : null;
  if (!url || url.username || url.password || url.hash || url.pathname !== "/seller/onboarding/storage"
    || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
    || url.searchParams.size !== 1 || url.searchParams.get("deviceId") !== identity.settings.device.id) {
    throw new StorageProblem(configured ? unavailable : NOT_CONFIGURED);
  }
  return {
    configured,
    connection: readConnection(connection),
    market: { apiBaseUrl, credential },
    url: url.href,
  };
};
