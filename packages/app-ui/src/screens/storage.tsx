import { useState } from "react";

import { post } from "../api";
import { useAction, useOverview } from "../state";
import { Badge, Button, Choices, Field, OutsideLink, Problem, Section } from "../ui";

type Kind = "aws-s3" | "cloudflare-r2" | "other";
const EMPTY = { accessKeyId: "", account: "", bucket: "", endpoint: "", region: "", secretAccessKey: "" };

export function StorageForm({ onDone }: { readonly onDone?: () => void }) {
  const [kind, setKind] = useState<Kind>("cloudflare-r2");
  const [values, setValues] = useState(EMPTY);
  const { error, isBusy, run } = useAction();
  const bind = (name: keyof typeof EMPTY) => ({
    onChange: (event: { readonly target: { readonly value: string } }) => setValues((now) => ({ ...now, [name]: event.target.value })),
    value: values[name],
  });
  const isReady = Boolean(values.bucket && values.accessKeyId && values.secretAccessKey
    && (kind !== "cloudflare-r2" || values.account) && (kind !== "other" || values.endpoint));
  return (
    <Section description="Your chats are kept in storage you own, not Traice's. Traicer needs a key for it. The key is locked on this computer and never goes to Traice." title="Connect your storage">
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          void run(() => post("/storage", { ...values, kind })).then((isDone) => {
            if (!isDone) return;
            setValues(EMPTY);
            onDone?.();
          });
        }}
      >
        <Choices label="Where is your storage?" onChange={setKind} options={[{ label: "Cloudflare R2", value: "cloudflare-r2" }, { label: "Amazon S3", value: "aws-s3" }, { label: "Another S3 service", value: "other" }]} value={kind} />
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
    </Section>
  );
}

export function StoragePanel() {
  const { data: { storage } } = useOverview();
  const [isChanging, setIsChanging] = useState(false);
  if (!storage.isConnected || isChanging) return <StorageForm onDone={() => setIsChanging(false)} />;
  return (
    <Section action={<Badge tone="good">Connected</Badge>} title="Your storage">
      <div className="split">
        <p><strong>{storage.bucket}</strong><br /><span className="hint">{storage.place}. Your saved traces are here, locked with a key only this computer has.</span></p>
        <Button onClick={() => setIsChanging(true)}>Use a new key</Button>
      </div>
    </Section>
  );
}
