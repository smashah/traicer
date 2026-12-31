import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/react/number-input";
import { useState } from "react";

import { post } from "../api";
import { useAction, useOverview } from "../state";
import { Button, Empty, Icon, LinkButton, Notice, Page, Problem } from "../ui";
import { number, plural } from "../words";
import { AccountPanel } from "./account";

const priceFormat = { currency: "GBP", style: "currency" } as const;
const pounds = new Intl.NumberFormat("en-GB", priceFormat);
const perMillion = 1_000_000;
const priceKey = "traicer.examplePrice";

// The tab can leave for sign-in and come back. Keep only the example price here.
const readPrice = (): number | null => {
  try {
    const saved = sessionStorage.getItem(priceKey);
    if (saved === "") return null;
    const price = Number(saved ?? 1);
    return Number.isFinite(price) && price >= 0 ? price : 1;
  } catch {
    return 1;
  }
};

function ExampleSale() {
  const { data: { chats: { selectedUsage } } } = useOverview();
  const { chats, estimatedChats, tokens } = selectedUsage;
  const [price, setPrice] = useState(readPrice);
  const pence = price === null ? null : Math.round(price * 100);
  const amount = pence === null || !Number.isSafeInteger(pence) ? null : (tokens * pence) / perMillion / 100;
  return (
    <section aria-label="Example sale" className="earnings-card">
      <div className="earnings-scenario">
        <div>
          <h2>One sale before fees and tax</h2>
          <output aria-label="Example earnings" aria-live="polite">
            {amount === null ? "—" : amount > 0 && amount < 0.01 ? "Under £0.01" : pounds.format(amount)}
          </output>
          <p>{plural(chats, "checked chat")} · {plural(tokens, "token")}</p>
        </div>
        <Field className="earnings-price">
          <FieldLabel>Example price per million tokens</FieldLabel>
          <NumberInput
            format={priceFormat}
            largeStep={1}
            locale="en-GB"
            min={0}
            onValueChange={(next: number | null) => {
              setPrice(next);
              try {
                sessionStorage.setItem(priceKey, String(next ?? ""));
              } catch {
                // Keep the estimate usable even if this tab is out of storage.
              }
            }}
            smallStep={0.01}
            step={0.01}
            value={price}
          >
            <NumberInputGroup>
              <NumberInputControl inputMode="decimal" placeholder="Enter a price" />
            </NumberInputGroup>
          </NumberInput>
          <p className="hint">{amount === null ? "Enter a price in pounds." : "Try another price. It stays on this computer."}</p>
        </Field>
      </div>
      <Collapsible className="earnings-method">
        <CollapsibleTrigger>
          How we calculated this <Icon name="chevron" />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <p>
            Tokens are pieces of text. Traicer used the input and output counts from your selected chats before removing private details.
            {estimatedChats > 0 ? ` For ${plural(estimatedChats, "chat")} without usage data, Traicer estimated one token per four characters.` : ""}
          </p>
          <p>
            Divide the token count by one million and multiply by the example price.
            The starting £1 is just an example. You and the buyer agree on a fixed price for the whole set.
          </p>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}

export function Earnings({ onContinue }: { readonly onContinue: () => void }) {
  const { data: { chats, check } } = useOverview();
  const { error, isBusy, run } = useAction();
  const { selected, selectedChecked, selectedUsage } = chats;
  if (!selected) {
    return (
      <Page title="Potential earnings">
        <Empty action={<LinkButton href="#/chats" kind="primary">Choose chats</LinkButton>} icon="chat" title="Choose chats to see an estimate">
          Traicer will count the tokens in the chats you check.
        </Empty>
      </Page>
    );
  }
  const running = check.state === "running";
  const missing = selected - selectedUsage.chats;
  const canContinue = !running && selectedChecked === selected;
  const canCount = canContinue && selectedUsage.pendingChats > 0;
  return (
    <Page
      back={{ href: "#/review", label: "Review chats" }}
      description="Try a price for licensing your checked chats to one buyer. A sale isn’t guaranteed."
      title="Potential earnings"
    >
      <div className="earnings-flow">
        {missing > 0 ? (
          <Notice
            action={canCount
              ? <Button isBusy={isBusy} onClick={() => void run(() => post("/check", { action: "start" }))}>Count tokens</Button>
              : <LinkButton href="#/review">Review chats</LinkButton>}
            title={selectedUsage.chats ? `Estimate covers ${number(selectedUsage.chats)} of ${plural(selected, "selected chat")}` : "No token counts yet"}
          >
            {running ? "The estimate updates as Traicer checks your chats."
              : selectedChecked < selected ? "Finish checking the remaining chats to include them."
              : canCount ? `Traicer can read ${plural(selectedUsage.pendingChats, "chat")} again on this computer to count tokens.`
              : `Traicer couldn't count the tokens in ${plural(missing, "chat")}.`}
          </Notice>
        ) : null}
        <Problem>{error}</Problem>
        {selectedUsage.chats > 0 ? <ExampleSale /> : null}
        <AccountPanel {...(canContinue ? { onContinue } : {})} />
      </div>
    </Page>
  );
}
