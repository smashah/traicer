import { createS3CompatibleObjectStore, ManagedR2SessionError } from "@traice/storage-s3";

import { parseCloudflareAccountId } from "./cloudflare";

export const STORAGE_KINDS = ["cloudflare-r2", "aws-s3", "other"] as const;
export type StorageKind = (typeof STORAGE_KINDS)[number];

export interface ManagedStorageDetails {
  readonly bucket: string;
  readonly connectionId: string;
  readonly endpoint: string;
  readonly region: "auto";
}

export type StorageDetails = ManualStorageDetails | ManagedStorageDetails;

export interface ManualStorageDetails {
  readonly accessKeyId: string;
  readonly bucket: string;
  readonly endpoint: string;
  readonly region: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

/** A mistake the person can fix, worded so a page or terminal can show it as is. */
export class StorageProblem extends Error {}

const LOOPBACK = new Set(["127.0.0.1", "localhost"]);
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u;
const REGION = /^[a-z0-9-]{2,40}$/u;

const parseEndpoint = (value: string): string => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new StorageProblem("The storage address should start with https://");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new StorageProblem("The storage address shouldn't have a password, question mark or # in it");
  }
  if (url.protocol !== "https:" && !LOOPBACK.has(url.hostname)) {
    throw new StorageProblem("The storage address should start with https://");
  }
  return url.origin;
};

/** Cloudflare shows a whole address beside a new key, so take that or the bare account ID. */
const parseR2Endpoint = (value: string): string => {
  if (/^https?:/iu.test(value)) return parseEndpoint(value);
  try {
    return `https://${parseCloudflareAccountId(value)}.r2.cloudflarestorage.com`;
  } catch {
    throw new StorageProblem("Paste your Cloudflare account ID (32 letters and numbers), or the S3 address Cloudflare shows with your key");
  }
};

const resolveEndpoint = (kind: StorageKind, region: string, values: Readonly<Record<string, string | undefined>>) => {
  if (kind === "cloudflare-r2") return parseR2Endpoint(values.account?.trim() ?? "");
  if (kind === "aws-s3") return `https://s3.${region}.amazonaws.com`;
  return parseEndpoint(values.endpoint?.trim() ?? "");
};

export const parseStorageDetails = (
  values: Readonly<Record<string, string | undefined>>
): ManualStorageDetails => {
  const kind = STORAGE_KINDS.find((candidate) => candidate === values.kind);
  if (!kind) throw new StorageProblem("Choose where your storage is");
  const region = kind === "cloudflare-r2" ? "auto" : (values.region?.trim() || "us-east-1");
  if (!REGION.test(region)) throw new StorageProblem("The region should look like eu-west-2");
  const bucket = values.bucket?.trim() ?? "";
  if (!BUCKET.test(bucket)) {
    throw new StorageProblem("The bucket name can only have small letters, numbers, dots and dashes");
  }
  const accessKeyId = values.accessKeyId?.trim() ?? "";
  const secretAccessKey = values.secretAccessKey?.trim() ?? "";
  if (!accessKeyId || !secretAccessKey) {
    throw new StorageProblem("Paste both parts of the key: the access key ID and the secret access key");
  }
  const sessionToken = values.sessionToken?.trim();
  return {
    accessKeyId,
    bucket,
    endpoint: resolveEndpoint(kind, region, values),
    region,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
  };
};

const explain = (error: unknown): string => {
  const { $metadata, name } = (error ?? {}) as {
    readonly $metadata?: { readonly httpStatusCode?: number };
    readonly name?: string;
  };
  if (name === "NoSuchBucket") return "There's no bucket with that name in this account. Check the name.";
  if (name === "InvalidAccessKeyId" || name === "SignatureDoesNotMatch") {
    return "Your storage didn't accept that key. Copy both parts again.";
  }
  if (name === "AccessDenied" || $metadata?.httpStatusCode === 401 || $metadata?.httpStatusCode === 403) {
    return "That key can't write to this bucket. It needs permission to read and write objects in it.";
  }
  if ($metadata?.httpStatusCode === 507) return "That storage is full. Make some room, or use another bucket.";
  return "Traicer couldn't reach that storage. Check the address, the region and your connection.";
};

/** Saves, reads back and deletes a small test file. The raw error can hold the bucket address, so it stops here. */
export const checkStorage = async (
  details: StorageDetails,
  market?: { readonly apiBaseUrl: string; readonly credential: string }
): Promise<void> => {
  const access = "connectionId" in details
    ? market && { ...market, connectionId: details.connectionId }
    : details;
  if (!access) throw new StorageProblem("Sign in to Traice Market first.");
  let checks: Readonly<Record<string, boolean>>;
  try {
    const store = createS3CompatibleObjectStore({
      addressingStyle: "path",
      bucket: details.bucket,
      endpoint: details.endpoint,
      prefix: "traices/",
      signingRegion: details.region,
      storageCapabilityProfileId: "s3-compatible:existing-s3",
    }, access);
    ({ checks } = await store.probe());
  } catch (error) {
    if ("connectionId" in details) {
      if (error instanceof ManagedR2SessionError) throw new StorageProblem(error.message);
      throw new StorageProblem("Traicer couldn’t complete the file check in R2. Check your connection and retry with the same bucket.");
    }
    throw new StorageProblem(explain(error));
  }
  if (!Object.values(checks).every(Boolean)) {
    throw new StorageProblem("Your storage saved a test file but didn't return or delete it correctly. Traicer needs permission to read, write and delete objects.");
  }
};
