import { Button as SdkButton, type ButtonProps } from "@ui-sdk/react/button";
import { Progress as SdkProgress, ProgressIndicator, ProgressTrack } from "@ui-sdk/react/progress";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { type InputHTMLAttributes, type ReactNode, useEffect, useId, useRef } from "react";

import { openLink } from "./state";

const PATHS = {
  alert: "M12 9v4m0 4h.01M10.3 3.9 2.4 17.6A2 2 0 0 0 4.1 20.6h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z",
  archive: "M3 4h18v5H3zM5 9v11h14V9M10 13h4",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  back: "M19 12H5m6 6-6-6 6-6",
  chat: "M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.9A8 8 0 1 1 21 12Z",
  check: "m5 12.5 4.5 4.5L19 7.5",
  chevron: "m9 6 6 6-6 6",
  cloud: "M7 19a5 5 0 0 1-.7-9.95A6.5 6.5 0 0 1 18.8 10.6 4.3 4.3 0 0 1 18 19Z",
  file: "M14 3H6v18h12V7zM14 3v4h4M12 11v6m-3-3h6",
  folder: "M3 6h6l2 2.5h10V19H3z",
  gear: "M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4ZM19.4 13.5l1.6 1.2-2 3.4-1.9-.7a7.5 7.5 0 0 1-2.6 1.5l-.3 2h-4l-.3-2a7.5 7.5 0 0 1-2.6-1.5l-1.9.7-2-3.4 1.6-1.2a7.6 7.6 0 0 1 0-3L3.400 9.300l2-3.4 1.9.7a7.5 7.5 0 0 1 2.6-1.5l.3-2h4l.3 2a7.500 7.500 0 0 1 2.600 1.500l1.900-.7 2 3.400-1.600 1.200a7.600 7.600 0 0 1 0 3Z",
  home: "M4 11 12 4l8 7v9h-5v-6H9v6H4z",
  inbox: "M4 13 6.500 5h11L20 13v6H4zM4 13h4.500l1.500 2.500h4l1.500-2.500H20",
  link: "M10 14a4 4 0 0 0 5.700 0l3-3a4 4 0 0 0-5.700-5.700l-1 1M14 10a4 4 0 0 0-5.700 0l-3 3a4 4 0 0 0 5.700 5.700l1-1",
  lock: "M6 11h12v9H6zM8.500 11V8a3.500 3.500 0 0 1 7 0v3",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  pause: "M8 5v14M16 5v14",
  play: "m6 4 13 8-13 8z",
  record: "M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm0-5a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm9 3-4.500-4.500",
  shield: "M12 3 5 6v5.500c0 4.300 2.900 7.700 7 9 4.100-1.300 7-4.700 7-9V6z",
  trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM5 20.500a7 7 0 0 1 14 0",
  x: "m6 6 12 12M18 6 6 18",
} as const;
export type IconName = keyof typeof PATHS;

export function Icon({ name, className = "" }: { readonly className?: string; readonly name: IconName }) {
  return (
    <svg aria-hidden="true" className={`icon ${className}`} fill="none" viewBox="0 0 24 24">
      <path d={PATHS[name]} />
    </svg>
  );
}

export type ButtonKind = "danger" | "plain" | "primary" | "quiet";
export function Button({ busyLabel, children, icon, isBusy = false, kind = "plain", ...props }: Omit<ButtonProps, "children"> & {
  readonly children: ReactNode;
  readonly busyLabel?: string;
  readonly icon?: IconName;
  readonly isBusy?: boolean;
  readonly kind?: ButtonKind;
}) {
  return (
    <SdkButton {...props} aria-busy={isBusy || undefined} className={`button ${kind}`} disabled={props.disabled || isBusy} type={props.type ?? "button"}>
      {icon ? <Icon name={icon} /> : null}
      <span>{isBusy && busyLabel ? busyLabel : children}</span>
    </SdkButton>
  );
}

export function LinkButton({ children, href, icon, kind = "plain" }: { readonly children: ReactNode; readonly href: string; readonly icon?: IconName; readonly kind?: ButtonKind }) {
  return (
    <a className={`button ${kind}`} href={href}>
      {icon ? <Icon name={icon} /> : null}
      <span>{children}</span>
    </a>
  );
}

/** A website, opened in the person's own browser. */
export function OutsideLink({ children, name }: { readonly children: ReactNode; readonly name: string }) {
  return (
    <button className="text-link" onClick={() => openLink(name)} type="button">
      {children}
      <span className="sr-only"> (opens in your browser)</span>
    </button>
  );
}

export function Page({ action, back, children, description, title }: {
  readonly action?: ReactNode;
  readonly back?: { readonly href: string; readonly label: string };
  readonly children: ReactNode;
  readonly description?: ReactNode;
  readonly title: string;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${title} · Traicer`;
    // Keyboard and screen reader users start at the top of the new page.
    heading.current?.focus({ preventScroll: true });
    scrollTo(0, 0);
  }, [title]);
  return (
    <div className="page">
      {back ? <a className="back" href={back.href}><Icon name="back" />{back.label}</a> : null}
      <header className="page-header">
        <div>
          <h1 ref={heading} tabIndex={-1}>{title}</h1>
          {description ? <p className="description">{description}</p> : null}
        </div>
        {action ? <div className="page-action">{action}</div> : null}
      </header>
      {children}
    </div>
  );
}

export function Section({ action, children, description, isFlush = false, title }: {
  readonly action?: ReactNode;
  readonly children: ReactNode;
  readonly description?: ReactNode;
  readonly isFlush?: boolean;
  readonly title?: string;
}) {
  const id = useId();
  return (
    <section aria-labelledby={title ? id : undefined} className="section">
      {title ? (
        <header className="section-header">
          <div>
            <h2 id={id}>{title}</h2>
            {description ? <p>{description}</p> : null}
          </div>
          {action}
        </header>
      ) : null}
      <div className={isFlush ? "section-rows" : "section-content"}>{children}</div>
    </section>
  );
}

export type Tone = "danger" | "good" | "info" | "neutral" | "warning";
export function Notice({ action, children, title, tone = "info" }: { readonly action?: ReactNode; readonly children?: ReactNode; readonly title?: string; readonly tone?: Tone }) {
  return (
    <div className={`notice ${tone}`} role={tone === "danger" ? "alert" : undefined}>
      <Icon name={tone === "good" ? "check" : tone === "info" || tone === "neutral" ? "shield" : "alert"} />
      <div className="notice-text">
        {title ? <strong>{title}</strong> : null}
        {children ? <div>{children}</div> : null}
      </div>
      {action ? <div className="notice-action">{action}</div> : null}
    </div>
  );
}
export const Problem = ({ children }: { readonly children?: string | undefined }) =>
  children ? <Notice tone="danger">{children}</Notice> : null;

export function Badge({ children, tone = "neutral" }: { readonly children: ReactNode; readonly tone?: Tone }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function Empty({ action, children, icon = "inbox", title }: { readonly action?: ReactNode; readonly children?: ReactNode; readonly icon?: IconName; readonly title: string }) {
  return (
    <div className="empty">
      <span className="empty-icon"><Icon name={icon} /></span>
      <h2>{title}</h2>
      {children ? <p>{children}</p> : null}
      {action}
    </div>
  );
}

export function Failed({ children, onRetry }: { readonly children: string; readonly onRetry: () => void }) {
  return (
    <div className="empty" role="alert">
      <span className="empty-icon danger"><Icon name="alert" /></span>
      <h2>This couldn't be shown</h2>
      <p>{children}</p>
      <Button onClick={onRetry}>Try again</Button>
    </div>
  );
}

export function Skeleton({ rows = 4 }: { readonly rows?: number }) {
  return (
    <div className="skeleton" role="status">
      <span className="sr-only">Loading</span>
      {Array.from({ length: rows }, (_, index) => <div aria-hidden="true" key={index}><i /><i /></div>)}
    </div>
  );
}

export function Progress({ label, max, value }: { readonly label: string; readonly max: number; readonly value: number }) {
  return (
    <SdkProgress aria-label={label} max={Math.max(1, max)} value={max > 0 ? Math.min(value, max) : null}>
      <ProgressTrack className="progress"><ProgressIndicator /></ProgressTrack>
    </SdkProgress>
  );
}

export function Field({ hint, label, ...props }: InputHTMLAttributes<HTMLInputElement> & { readonly hint?: ReactNode; readonly label: string }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input {...props} aria-describedby={hint ? `${id}-hint` : undefined} autoCapitalize="none" autoComplete="off" id={id} spellCheck={false} />
      {hint ? <p className="hint" id={`${id}-hint`}>{hint}</p> : null}
    </div>
  );
}

export function CheckBox({ checked, children, isMixed = false, label, onChange, ...props }: {
  readonly checked: boolean;
  readonly children?: ReactNode;
  readonly disabled?: boolean;
  readonly isMixed?: boolean;
  readonly label?: string;
  readonly onChange: (checked: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (input.current) input.current.indeterminate = isMixed && !checked;
  }, [checked, isMixed]);
  const box = <input {...props} aria-label={label} checked={checked} onChange={(event) => onChange(event.target.checked)} ref={input} type="checkbox" />;
  return children ? <label className="check-line">{box}<span>{children}</span></label> : <label className="check-box">{box}</label>;
}

export function Choices<T extends string>({ label, onChange, options, value }: {
  readonly label: string;
  readonly onChange: (value: T) => void;
  readonly options: readonly { readonly label: ReactNode; readonly value: T }[];
  readonly value: T;
}) {
  return (
    <SegmentedControl<T> aria-label={label} className="choices" onValueChange={(next) => {
      if (next !== null) onChange(next);
    }} value={value}>
      {options.map((option) => (
        <SegmentedControlItem key={option.value} value={option.value}>{option.label}</SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

export function Select({ label, onChange, options, value }: {
  readonly label: string;
  readonly onChange: (value: string) => void;
  readonly options: readonly { readonly label: string; readonly value: string }[];
  readonly value: string;
}) {
  return (
    <label className="select">
      <span className="sr-only">{label}</span>
      <select onChange={(event) => onChange(event.target.value)} value={value}>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  );
}

export function Dialog({ children, isOpen, onClose, title }: { readonly children: ReactNode; readonly isOpen: boolean; readonly onClose: () => void; readonly title: string }) {
  const element = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    if (isOpen && !element.current?.open) element.current?.showModal();
    if (!isOpen && element.current?.open) element.current.close();
  }, [isOpen]);
  return (
    <dialog aria-labelledby={id} onClose={onClose} ref={element}>
      {isOpen ? (
        <>
          <header>
            <h2 id={id}>{title}</h2>
            <button className="icon-button" onClick={onClose} type="button"><Icon name="x" /><span className="sr-only">Close</span></button>
          </header>
          {children}
        </>
      ) : null}
    </dialog>
  );
}

export function Row({ children, detail, end, href, start, title }: {
  readonly children?: ReactNode;
  readonly detail?: ReactNode;
  readonly end?: ReactNode;
  readonly href?: string;
  readonly start?: ReactNode;
  readonly title: ReactNode;
}) {
  const body = (
    <span className="row-text">
      <span className="row-title">{title}</span>
      {detail ? <span className="row-detail">{detail}</span> : null}
      {children}
    </span>
  );
  return (
    <div className="row">
      {start}
      {href ? <a className="row-link" href={href}>{body}<Icon className="row-arrow" name="chevron" /></a> : body}
      {end}
    </div>
  );
}
