import type { CloudflareStatus } from "@traice/local-app/contract";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { useEffect, useState } from "react";

import { get, post } from "../api";
import { useAction, useLoad, useOverview } from "../state";
import { Badge, Button, Choices, Field, Icon, LinkButton, Notice, OutsideLink, Page, Problem, Section } from "../ui";

type Kind = "aws-s3" | "cloudflare-r2" | "other";
const EMPTY = { accessKeyId: "", account: "", bucket: "", endpoint: "", region: "", secretAccessKey: "" };

function CloudflarePicker({ onDone }: { readonly onDone: () => void }) {
  const { data: { isDesktop, storage }, refresh } = useOverview();
  const { error, errorCode, isBusy, run, clear } = useAction("Traicer couldn’t update the R2 connection. Refresh the bucket details before continuing.");
  const [attempt, setAttempt] = useState(0);
  const [isReopening, setIsReopening] = useState(false);
  const { data, error: loadError, reload } = useLoad(
    (signal) => get<CloudflareStatus>("/storage/cloudflare", signal),
    `cloudflare:${attempt}`,
    "Check again to reload the bucket you chose on Traice Market. You don’t need to create another bucket."
  );
  const [picker, setPicker] = useState<{ url: string; previous: string | undefined }>();
  const current = storage.connectionId;
  const choice = data?.connection;
  const detached = current !== undefined && data?.configured && choice?.id !== current;

  useEffect(() => {
    if (!picker) return;
    const timeout = setTimeout(() => setPicker(undefined), 15 * 60_000);
    window.addEventListener("focus", reload);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener("focus", reload);
    };
  }, [picker, reload]);

  useEffect(() => {
    if (!picker || !data) return;
    if (!data.configured || picker.previous !== data.connection?.id) {
      setPicker(undefined);
      return;
    }
    // A slow request should finish before the next refresh starts.
    const timer = setTimeout(reload, 5000);
    return () => clearTimeout(timer);
  }, [picker, data, reload]);

  const open = () => void run(async () => {
    const { url } = await post<{ url: string }>("/storage/cloudflare/open");
    if (isDesktop) setPicker({ url, previous: choice?.id });
    else location.assign(url);
  });
  const confirm = (action: "connect" | "disconnect", id: string) => {
    void run(() => post(`/storage/cloudflare/${action}`, { id })).then((ok) => {
      if (ok) onDone();
    });
  };

  // The probe and save already succeeded. Reopening settings must not repeat either one.
  if (errorCode === "bucket_saved") return (
    <Notice
      action={<Button busyLabel="Reloading…" isBusy={isReopening} onClick={() => {
        setIsReopening(true);
        void refresh().finally(() => setIsReopening(false));
      }}>Reload settings</Button>}
      title="R2 access confirmed. Your bucket choice is saved."
      tone="warning"
    >
      {error}
    </Notice>
  );
  if (loadError) return (
    <Notice action={<Button onClick={() => setAttempt((value) => value + 1)}>Check connection</Button>} title="Traicer couldn’t load your R2 connection" tone="warning">
      <p>{loadError}</p>
      <p>Checking the connection won’t upload any chats.</p>
    </Notice>
  );
  if (!data) return <p role="status">Checking which R2 bucket you chose on Traice Market…</p>;
  if (!data.configured) return (
    <Notice action={<Button onClick={reload}>Refresh</Button>} tone={current ? "warning" : "neutral"}>
      {current
        ? "Traice Market can’t confirm your bucket access right now. Try again later."
        : "Cloudflare sign-in isn’t available on this server. You can use your own R2 key below."}
    </Notice>
  );
  return (
    <div className="cloudflare-picker">
      <div className="storage-heading">
        <span className="storage-symbol"><Icon name="cloud" /></span>
        <div>
          <h3>{current ? storage.bucket : choice ? choice.bucket : "Connect Cloudflare R2"}</h3>
          <p>{detached
            ? "Access was removed on Traice Market. Disconnect this computer to stop recording. Your files stay in R2."
            : current ? "Traice Market manages access to this bucket. Disconnect it there first to change buckets."
            : choice ? "Traicer will write, read and delete a small test file in this bucket. Your chats stay on this computer until you confirm the save."
            : "Sign in with Cloudflare on Traice Market, then choose a bucket or create one."}</p>
        </div>
      </div>
      {!current ? (
        <p className="hint">
          Traice Market grants this computer temporary access to the <code>traices/</code> folder. Your encrypted chats go straight to R2.
          {choice && !isDesktop ? " Varlock may ask you to unlock your local settings." : null}
        </p>
      ) : null}
      <Problem>{error}</Problem>
      {picker ? (
        <div className="storage-wait">
          <p role="status">Finish on Traice Market. This page updates automatically.</p>
          <div className="buttons">
            <a href={picker.url} rel="noopener noreferrer" target="_blank">Reopen Traice Market</a>
            <Button onClick={reload}>Refresh</Button>
            <Button kind="quiet" onClick={() => setPicker(undefined)}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="buttons">
          {detached ? (
            <Button data-agent-confirm="Stops recording and removes local bucket access" isBusy={isBusy} onClick={() => confirm("disconnect", current)}>Disconnect this computer</Button>
          ) : current ? (
            <Button isBusy={isBusy} onClick={open}>Manage on Traice Market</Button>
          ) : choice ? (
            <Button busyLabel="Checking access…" data-agent-confirm="Connects this computer to the selected bucket" isBusy={isBusy} kind="primary" onClick={() => confirm("connect", choice.id)}>Use this bucket</Button>
          ) : (
            <Button busyLabel="Opening…" icon="link" isBusy={isBusy} kind="primary" onClick={open}>Connect with Cloudflare</Button>
          )}
          {choice && !current ? <Button disabled={isBusy} kind="quiet" onClick={open}>Manage choice</Button> : null}
          <Button disabled={isBusy} kind="quiet" onClick={() => { clear(); reload(); }}>Refresh</Button>
        </div>
      )}
    </div>
  );
}

function ManualStorage({ kind, onDone }: { readonly kind: Kind; readonly onDone: () => void }) {
  const [values, setValues] = useState(EMPTY);
  const { error, isBusy, run } = useAction();
  const bind = (name: keyof typeof EMPTY) => ({
    onChange: (event: { readonly target: { readonly value: string } }) => setValues((now) => ({ ...now, [name]: event.target.value })),
    value: values[name],
  });
  const isReady = Boolean(values.bucket && values.accessKeyId && values.secretAccessKey
    && (kind !== "cloudflare-r2" || values.account) && (kind !== "other" || values.endpoint));
  return (
    <form
      className="form manual-storage"
      data-agent-hidden=""
      onSubmit={(event) => {
        event.preventDefault();
        void run(() => post("/storage", { ...values, kind })).then((ok) => {
          if (ok) {
            setValues(EMPTY);
            onDone();
          }
        });
      }}
    >
      <p className="hint">Traicer encrypts this key on your computer. It stays here.</p>
      {kind === "cloudflare-r2" ? (
        <ol className="steps">
          <li><OutsideLink name="cloudflareBucket">Create a bucket</OutsideLink>, unless you have one for this.</li>
          <li><OutsideLink name="cloudflareKeys">Create an API token</OutsideLink>. Choose <b>Object Read &amp; Write</b>, for that bucket only.</li>
          <li>Copy what Cloudflare shows you into the boxes below.</li>
        </ol>
      ) : null}
      {kind === "aws-s3" ? <p className="hint">Use a bucket just for this, and <OutsideLink name="amazonKeys">an access key</OutsideLink> that can only read, write and delete files in it.</p> : null}
      <Field label="Bucket name" {...bind("bucket")} />
      {kind === "cloudflare-r2" ? <Field hint="Cloudflare shows the address next to your new key." label="Account ID or S3 address" {...bind("account")} /> : null}
      {kind === "other" ? <Field hint="Starts with https://" label="Storage address" {...bind("endpoint")} /> : null}
      {kind === "cloudflare-r2" ? null : <Field hint={kind === "aws-s3" ? "Such as eu-west-2." : "Leave it empty if your storage doesn't have one."} label="Region" {...bind("region")} />}
      <Field label="Access key ID" {...bind("accessKeyId")} />
      <Field label="Secret access key" type="password" {...bind("secretAccessKey")} />
      <Problem>{error}</Problem>
      <div className="submit">
        <Button busyLabel="Checking your storage…" disabled={!isReady} isBusy={isBusy} kind="primary" type="submit">Check and connect</Button>
        <span className="hint">{isReady ? "Traicer saves a small test file, reads it back and deletes it." : "Fill in every box first."}</span>
      </div>
    </form>
  );
}

export function StorageForm({ onDone = () => undefined }: { readonly onDone?: () => void }) {
  const [kind, setKind] = useState<Kind>("cloudflare-r2");
  const { data: { account } } = useOverview();
  return (
    <Section title="Storage provider">
      <div className="storage-provider">
        <Choices label="Storage provider" onChange={setKind} options={[{ label: "Cloudflare R2", value: "cloudflare-r2" }, { label: "Amazon S3", value: "aws-s3" }, { label: "Other S3", value: "other" }]} value={kind} />
        {kind === "cloudflare-r2" ? (
          <>
            {account.isConnected ? <CloudflarePicker onDone={onDone} /> : (
              <p className="hint">Sign in to Traice Market to choose or create an R2 bucket with Cloudflare. You can also connect directly with your own key.</p>
            )}
            <Collapsible className="manual-r2" defaultOpen={!account.isConnected} key={String(account.isConnected)}>
              <CollapsibleTrigger>Use my own R2 access key <Icon name="chevron" /></CollapsibleTrigger>
              <CollapsiblePanel><ManualStorage kind={kind} onDone={onDone} /></CollapsiblePanel>
            </Collapsible>
          </>
        ) : <ManualStorage key={kind} kind={kind} onDone={onDone} />}
      </div>
    </Section>
  );
}

export function StoragePanel() {
  const { data: { storage } } = useOverview();
  const [isChanging, setIsChanging] = useState(false);
  if (!storage.isConnected || isChanging) return (
    <div className="stack">
      <StorageForm onDone={() => setIsChanging(false)} />
      {isChanging ? <div><Button onClick={() => setIsChanging(false)}>Cancel change</Button></div> : null}
    </div>
  );
  if (storage.managed) return (
    <Section title="Cloudflare R2"><CloudflarePicker onDone={() => setIsChanging(false)} /></Section>
  );
  return (
    <Section action={<Badge tone="good">Connected</Badge>} title="Your storage">
      <div className="split">
        <p><strong>{storage.bucket}</strong><br /><span className="hint">{storage.place}. Only this computer has the key to unlock your chats.</span></p>
        <Button onClick={() => setIsChanging(true)}>Change storage</Button>
      </div>
    </Section>
  );
}

export function StorageStep({ onContinue }: { readonly onContinue: () => void }) {
  const { data: { storage, account } } = useOverview();
  return (
    <Page
      back={{ href: "#/earnings", label: "Potential earnings" }}
      description="Traicer encrypts each chat here before it goes to your storage. Only this computer has the key to unlock it."
      title="Choose your storage"
    >
      {storage.isConnected ? (
        <Notice action={<Button icon="arrow" kind="primary" onClick={onContinue}>Review and save</Button>} title="Storage connected" tone="good">
          <strong>{storage.bucket}{storage.place ? ` · ${storage.place}` : ""}</strong>
          <p>Review your selection next. Traicer will only upload these chats when you confirm.</p>
        </Notice>
      ) : (
        <>
          {!account.isConnected ? <div><LinkButton href="#/earnings" icon="user">Sign in to Traice Market</LinkButton></div> : null}
          <StorageForm />
        </>
      )}
    </Page>
  );
}
