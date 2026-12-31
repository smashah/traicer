import { bytesToBase64Url, constantTimeEqual } from "@traice/crypto";

import { parseStorageDetails, StorageProblem, type ManualStorageDetails as StorageDetails } from "@traice/local-app/storage-details";

/**
 * A page only this computer can open, so storage keys go from the browser to
 * Traicer without passing through a chat, a shell history or an agent's context.
 */
export interface SetupPageDefaults {
  readonly account?: string;
  readonly bucket?: string;
}

export interface ConnectionPrompt {
  readonly fingerprint: string;
  readonly userCode: string;
  readonly verificationUrl: string;
}

export interface SetupPage {
  readonly finish: (setupUrl?: string) => void;
  readonly showConnection: (prompt: ConnectionPrompt) => void;
  readonly stop: () => Promise<void>;
  /** Settles when the person has given keys that work, or fails after `timeoutMs`. */
  readonly storage: (timeoutMs: number) => Promise<StorageDetails>;
  readonly url: string;
}

type Stage =
  | { readonly name: "connect"; readonly prompt: ConnectionPrompt }
  | { readonly name: "done"; readonly setupUrl?: string }
  | { readonly name: "preparing" }
  | { readonly name: "storage" };

const MAX_FORM_BYTES = 16_384;

const escapeHtml = (value: string): string => value.replaceAll(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);

const style = `
:root{color-scheme:light dark;--bg:#fff;--ink:#17171a;--soft:#5d5d66;--line:#dcdce1;--box:#f6f6f8;--accent:#1c5fd4;--on:#fff;--bad:#b3261e}
@media(prefers-color-scheme:dark){:root{--bg:#141416;--ink:#f1f1f3;--soft:#a9a9b3;--line:#37373d;--box:#1e1e22;--accent:#8ab4ff;--on:#10131a;--bad:#ff9d94}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,sans-serif}
main{max-width:36rem;margin:0 auto;padding:2rem 1.25rem 4rem}h1{font-size:1.6rem;line-height:1.25;margin:0 0 .5rem}p{margin:.5rem 0}
.soft,small{color:var(--soft)}small{display:block;font-size:.875rem}form{margin-top:1.5rem;display:grid;gap:1.25rem}
fieldset{border:0;padding:0;margin:0;display:grid;gap:.5rem}legend,.label{font-weight:600;padding:0}.choice{display:flex;gap:.6rem;align-items:center;min-height:2.75rem;padding:0 .9rem;border:1px solid var(--line);border-radius:.6rem;cursor:pointer}
.choice:has(:checked){border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}.field{display:grid;gap:.3rem}
input:not([type=radio]){width:100%;min-height:2.75rem;padding:.5rem .75rem;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:.6rem}
a{color:var(--accent)}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button,.button{display:inline-flex;align-items:center;justify-content:center;min-height:2.9rem;padding:.5rem 1.25rem;border:0;border-radius:.6rem;background:var(--accent);color:var(--on);font:600 1rem/1.2 system-ui,sans-serif;text-decoration:none;cursor:pointer}
.error{border:1px solid var(--bad);color:var(--bad);border-radius:.6rem;padding:.75rem 1rem;margin-top:1rem}.box{background:var(--box);border-radius:.6rem;padding:1rem 1.1rem;margin:1.25rem 0}
.code{font:600 1.6rem/1.3 ui-monospace,monospace;letter-spacing:.06em}.mono{font:.85rem/1.5 ui-monospace,monospace;overflow-wrap:anywhere}ol{padding-left:1.25rem;margin:.5rem 0}
form:not(:has([value=cloudflare-r2]:checked)) .r2,form:not(:has([value=aws-s3]:checked)) .aws,form:not(:has([value=other]:checked)) .other{display:none}
form:has([value=cloudflare-r2]:checked) .region{display:none}`;

const storageForm = (action: string, values: Readonly<Record<string, string | undefined>>, problem?: string): string => {
  const kind = values.kind ?? "cloudflare-r2";
  const value = (name: string) => escapeHtml(values[name] ?? "");
  const choice = (name: string, label: string) =>
    `<label class="choice"><input type="radio" name="kind" value="${name}"${kind === name ? " checked" : ""}> ${label}</label>`;
  const field = (name: string, label: string, hint: string, extra = "") => `<label class="field ${extra}"><span class="label">${label}</span>
<input name="${name}" value="${value(name)}" autocomplete="off" autocapitalize="none" spellcheck="false">${hint ? `<small>${hint}</small>` : ""}</label>`;
  return `<h1>Connect your storage</h1>
<p>Your recorded sessions are encrypted and kept in storage you own. Traicer needs a key for it.</p>
<p class="soft">This page runs on your computer. Your key is encrypted here and never goes to Traice or your AI agent.</p>
${problem ? `<p class="error" role="alert">${escapeHtml(problem)}</p>` : ""}
<form method="post" action="${action}">
<fieldset><legend>Where is your storage?</legend>${choice("cloudflare-r2", "Cloudflare R2")}${choice("aws-s3", "Amazon S3")}${choice("other", "Something else that works like S3")}</fieldset>
<div class="box r2"><span class="label">On Cloudflare</span><ol>
<li><a href="https://dash.cloudflare.com/?to=/:account/r2/new" target="_blank" rel="noopener noreferrer">Create a bucket</a>, unless you have one for this.</li>
<li><a href="https://dash.cloudflare.com/?to=/:account/r2/api-tokens" target="_blank" rel="noopener noreferrer">Create an API token</a>. Choose <b>Object Read &amp; Write</b> and only that bucket.</li>
<li>Copy what it shows into the boxes below.</li></ol></div>
<div class="box aws"><span class="label">On Amazon</span><p>Use a bucket just for this, and an access key that can only read, write and delete objects in it.</p></div>
${field("bucket", "Bucket name", "")}
${field("account", "Account ID or S3 address", "Cloudflare shows the address next to your new key.", "r2")}
${field("endpoint", "Storage address", "Starts with https://", "other")}
${field("region", "Region", "Such as eu-west-2. Leave it empty if your storage doesn't have one.", "region")}
${field("accessKeyId", "Access key ID", "")}
<label class="field"><span class="label">Secret access key</span><input name="secretAccessKey" type="password" autocomplete="off"></label>
<div><button type="submit">Check and save</button><small>Traicer saves a small test file, reads it back and deletes it.</small></div>
</form>`;
};

const connectView = ({ fingerprint, userCode, verificationUrl }: ConnectionPrompt): string => `<h1>Now connect your Traice account</h1>
<p>Your storage works. Sign in to Traice, or make an account, then approve this computer.</p>
<p><a class="button" href="${escapeHtml(verificationUrl)}" target="_blank" rel="noopener noreferrer">Open Traice</a></p>
<div class="box"><span class="label">Check that Traice shows the same code</span><p class="code">${escapeHtml(userCode)}</p>
<span class="label">and the same fingerprint</span><p class="mono">${escapeHtml(fingerprint)}</p></div>
<p class="soft" role="status">Waiting for you to approve it. This page changes when you have.</p>`;

const doneView = (setupUrl?: string): string => `<h1>That's everything from you</h1>
<p>Your agent finishes the rest. You can close this page and go back to your agent.</p>
${setupUrl ? `<p><a class="button" href="${escapeHtml(setupUrl)}">See what's left</a></p>` : ""}`;

const preparingView = "<h1>Your storage works</h1><p role=\"status\">Getting a code from Traice…</p>";

export const openSetupPage = (options: {
  readonly check: (details: StorageDetails) => Promise<void>;
  readonly defaults: SetupPageDefaults;
  /** False when the storage key is already saved, so the page starts at the connection step. */
  readonly needsStorage: boolean;
}): SetupPage => {
  const secretPath = `/${bytesToBase64Url(crypto.getRandomValues(new Uint8Array(24)))}`;
  let stage: Stage = { name: options.needsStorage ? "storage" : "preparing" };
  let settle: (details: StorageDetails) => void = () => undefined;
  const received = new Promise<StorageDetails>((resolve) => {
    settle = resolve;
  });

  const page = (body: string, status = 200): Response => {
    const nonce = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const watch = stage.name === "connect" || stage.name === "preparing"
      ? `<script nonce="${nonce}">setInterval(async()=>{const r=await fetch(location.pathname+"/stage").catch(()=>0);if(r&&r.ok&&await r.text()!=="${stage.name}")location.reload()},1500)</script>`
      : "";
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Set up Traicer</title><style nonce="${nonce}">${style}</style></head><body><main>${body}</main>${watch}</body></html>`,
      {
        headers: {
          "cache-control": "no-store",
          "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
          "content-type": "text/html; charset=utf-8",
          // "no-referrer" would make browsers send "Origin: null" with the form.
          "referrer-policy": "same-origin",
          "x-content-type-options": "nosniff",
        },
        status,
      }
    );
  };

  const view = (): Response => {
    if (stage.name === "storage") return page(storageForm(secretPath, { ...options.defaults }));
    if (stage.name === "connect") return page(connectView(stage.prompt));
    if (stage.name === "done") return page(doneView(stage.setupUrl));
    return page(preparingView);
  };

  const submit = async (request: Request, origin: string): Promise<Response> => {
    if (request.headers.get("origin") !== origin) return new Response("Forbidden", { status: 403 });
    if (stage.name !== "storage") return Response.redirect(`${origin}${secretPath}`, 303);
    const body = await request.text();
    if (body.length > MAX_FORM_BYTES) return new Response("Too large", { status: 413 });
    const values = Object.fromEntries(new URLSearchParams(body));
    try {
      const details = parseStorageDetails(values);
      await options.check(details);
      stage = { name: "preparing" };
      settle(details);
      return Response.redirect(`${origin}${secretPath}`, 303);
    } catch (error) {
      if (!(error instanceof StorageProblem)) throw error;
      // The secret is never sent back to the page.
      return page(storageForm(secretPath, { ...values, secretAccessKey: "" }, error.message), 422);
    }
  };

  const server = Bun.serve({
    error: () => new Response("Traicer couldn't do that. Go back and try again.", { status: 500 }),
    fetch: async (request, listener) => {
      const origin = `http://127.0.0.1:${listener.port}`;
      const url = new URL(request.url);
      // Another site can point its own name at this address, so the name has to match too.
      if (request.headers.get("host") !== `127.0.0.1:${listener.port}`) return new Response("Forbidden", { status: 403 });
      if (constantTimeEqual(url.pathname, `${secretPath}/stage`)) return new Response(stage.name, { headers: { "cache-control": "no-store" } });
      if (!constantTimeEqual(url.pathname, secretPath)) return new Response("Not found", { status: 404 });
      if (request.method === "POST") return await submit(request, origin);
      return request.method === "GET" ? view() : new Response("Not allowed", { status: 405 });
    },
    hostname: "127.0.0.1",
    idleTimeout: 60,
    port: 0,
  });

  return {
    finish: (setupUrl) => {
      stage = { name: "done", ...(setupUrl ? { setupUrl } : {}) };
    },
    showConnection: (prompt) => {
      stage = { name: "connect", prompt };
    },
    stop: async () => {
      await server.stop();
    },
    storage: async (timeoutMs) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          received,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Nobody filled in the storage page in time. Run this again to reopen it.")), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    url: `http://127.0.0.1:${server.port}${secretPath}`,
  };
};
