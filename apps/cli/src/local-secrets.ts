import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export type ExternalSecret =
  | "TRAICER_MARKETPLACE_CREDENTIAL"
  | "TRAICER_STORAGE_ACCESS_KEY_ID"
  | "TRAICER_STORAGE_SECRET_ACCESS_KEY"
  | "TRAICER_STORAGE_SESSION_TOKEN";

const secretsPath = (directory: string): string => resolve(directory, ".env.local");

const linePattern = (name: ExternalSecret): RegExp => new RegExp(`^${name}=(.*)$`, "mu");

/** Says whether a value is set. It never returns the value. */
export const hasLocalSecret = async (directory: string, name: ExternalSecret): Promise<boolean> => {
  const match = linePattern(name).exec(await readFile(secretsPath(directory), "utf8"));
  return Boolean(match?.[1]?.trim());
};

/** Encrypts each value before it reaches the disk, then replaces the file in one step. */
export const saveLocalSecrets = async (
  directory: string,
  values: Partial<Record<ExternalSecret, string>>,
  encryptSecret: (value: string) => Promise<string>
): Promise<void> => {
  const references = await Promise.all(
    Object.entries(values).map(async ([name, value]) => [
      name as ExternalSecret,
      value ? await encryptSecret(value) : "",
    ] as const)
  );
  const path = secretsPath(directory);
  let content = await readFile(path, "utf8");
  for (const [name, reference] of references) {
    const line = `${name}=${reference}`;
    content = linePattern(name).test(content)
      ? content.replace(linePattern(name), () => line)
      : `${content.trimEnd()}\n${line}\n`;
  }
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
};
