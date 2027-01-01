export interface ManagedR2Access {
  readonly connectionId: string;
  readonly apiBaseUrl: string;
  readonly credential?: string;
  readonly fetch?: (request: Request) => Promise<Response>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

const R2_ENDPOINT = /^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/u;
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u;
const DELIVERY_LIFETIME_MS = 15 * 60_000;

/** Only locally written messages can reach the storage setup screen. */
export class ManagedR2SessionError extends Error {}

export const managedR2Provider = (
  { apiBaseUrl, connectionId, credential, fetch: send = globalThis.fetch }: ManagedR2Access,
  storage: { readonly bucket: string; readonly endpoint: string; readonly prefix: string }
) => {
  if (!credential) throw new Error("Sign in to Traice Market to use this Cloudflare connection");
  if (!R2_ENDPOINT.test(storage.endpoint) || !BUCKET.test(storage.bucket) || storage.prefix !== "traices/") {
    throw new Error("Choose your Cloudflare bucket again in Traice Market");
  }
  const url = new URL("/api/v1/traicer/r2/credentials", apiBaseUrl);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
    throw new Error("Traice Market must use HTTPS outside local development");
  }

  return async () => {
    const response = await send(new Request(url, {
      body: JSON.stringify({ connectionId }),
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    })).catch(() => undefined);
    if (response?.status === 401) {
      throw new ManagedR2SessionError("Sign in to Traice Market again on this computer to renew access.");
    }
    if (response?.status === 403) {
      throw new ManagedR2SessionError("Traice Market declined temporary access. Open Manage choice to review the connection. You can keep the same bucket.");
    }
    if (!response?.ok) {
      throw new ManagedR2SessionError("Traice Market couldn’t issue temporary access. Try Use this bucket again in a moment.");
    }
    const body: unknown = await response.json().catch(() => undefined);
    const data: Record<string, unknown> = isRecord(body) && body.success === true && isRecord(body.data) ? body.data : {};
    const { accessKeyId, secretAccessKey, sessionToken, expiresAt } = data;
    // The SDK caches the provider result. Refresh early so a newly signed buyer link
    // remains usable for its full 15 minutes, even when a capture job runs for hours.
    const expiration = new Date(Date.parse(typeof expiresAt === "string" ? expiresAt : "") - DELIVERY_LIFETIME_MS);
    if (
      typeof accessKeyId !== "string" || !accessKeyId ||
      typeof secretAccessKey !== "string" || !secretAccessKey ||
      typeof sessionToken !== "string" || !sessionToken ||
      !(expiration.getTime() > Date.now())
    ) {
      throw new ManagedR2SessionError("The temporary Cloudflare session is invalid or expired. Try Use this bucket again.");
    }
    return { accessKeyId, expiration, secretAccessKey, sessionToken };
  };
};
