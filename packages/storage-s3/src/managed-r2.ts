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
    }));
    if (!response.ok) throw new Error("Traice Market couldn't renew access to your Cloudflare bucket");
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
      throw new Error("Traice Market didn't return a valid temporary Cloudflare session");
    }
    return { accessKeyId, expiration, secretAccessKey, sessionToken };
  };
};
