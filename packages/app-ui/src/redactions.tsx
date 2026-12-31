import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";

import { Icon } from "./ui";
import { number, plural, removedList, removedTotal, sentence } from "./words";

const VISIBLE = 3;

export function Redactions({ counts, checked, children }: {
  readonly counts: Readonly<Record<string, number>>;
  readonly checked?: number;
  readonly children?: React.ReactNode;
}) {
  const items = removedList(counts);
  const total = removedTotal(counts);
  const remaining = items.length - VISIBLE;
  const rows = items.map(({ name, count }) => (
    <li key={name}>
      <span>{sentence(name)}</span>
      <span aria-hidden="true" className="redaction-bar"><i style={{ width: `${100 * count / total}%` }} /></span>
      <strong>{number(count)}</strong>
    </li>
  ));
  return (
    <section className="redactions" aria-label="Removed details by category">
      <header>
        <h2><strong>{number(total)}</strong> {total === 1 ? "detail" : "details"} removed</h2>
        {checked !== undefined ? <span>Across {plural(checked, "checked chat")}</span> : null}
      </header>
      {items.length > 0 ? (
        <ul className="redaction-rows">{rows.slice(0, VISIBLE)}</ul>
      ) : <p className="hint">Traicer hasn’t found any matches.</p>}
      {remaining > 0 ? (
        <Collapsible className="redaction-more">
          <CollapsibleTrigger>
            <span className="expand">Show {number(remaining)} more {remaining === 1 ? "category" : "categories"}</span>
            <span className="collapse">Show fewer categories</span>
            <Icon name="chevron" />
          </CollapsibleTrigger>
          <CollapsiblePanel><ul className="redaction-rows">{rows.slice(VISIBLE)}</ul></CollapsiblePanel>
        </Collapsible>
      ) : null}
      {children}
    </section>
  );
}
