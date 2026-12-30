import type { AppSettings, ProjectList } from "@traice/local-app/contract";
import { useState } from "react";

import { get, post } from "../api";
import { useAction, useLoad, useOverview } from "../state";
import { readTheme, saveTheme, type Theme } from "../theme";
import { Button, CheckBox, Choices, Failed, OutsideLink, Problem, Section, Skeleton } from "../ui";
import { folderName, folderPath, plural, size } from "../words";

export function SettingsPanel() {
  const { data: { storage, version } } = useOverview();
  const settings = useLoad((signal) => get<AppSettings>("/settings", signal), "settings");
  const projects = useLoad((signal) => get<ProjectList>("/projects", signal), "projects");
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [word, setWord] = useState("");
  const [update, setUpdate] = useState<{ readonly available: boolean; readonly version?: string }>();
  const { error, isBusy, run } = useAction();
  const change = (path: string, body: object) => run(() => post(path, body)).then((isDone) => {
    settings.reload();
    projects.reload();
    return isDone;
  });
  if (settings.error) return <Section><Failed onRetry={settings.reload}>{settings.error}</Failed></Section>;
  if (!settings.data) return <Section><Skeleton /></Section>;
  const { agentInstructions, cache, desktop, folder, words } = settings.data;
  const leftOut = projects.data?.leftOut ?? [];
  return (
    <div className="stack">
      <Problem>{error}</Problem>
      <Section title="Look">
        <Choices
          label="Colours"
          onChange={(value) => {
            setTheme(value);
            saveTheme(value);
          }}
          options={[{ label: "Same as my computer", value: "system" }, { label: "Light", value: "light" }, { label: "Dark", value: "dark" }]}
          value={theme}
        />
      </Section>
      <Section description="Traicer takes these out of every chat you import. They're kept on this computer only." title="Words to always take out">
        <form
          className="inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            void change("/words", { change: "add", word }).then((isDone) => isDone && setWord(""));
          }}
        >
          <input aria-label="Words to take out" autoComplete="off" maxLength={200} onChange={(event) => setWord(event.target.value)} placeholder="A client, a project, a person" value={word} />
          <Button disabled={word.trim().length < 2} isBusy={isBusy} type="submit">Add</Button>
        </form>
        {words.length > 0 ? (
          <ul className="chips">
            {words.map((text) => (
              <li key={text}>
                <span>{text}</span>
                <button className="icon-button" onClick={() => void change("/words", { change: "remove", word: text })} type="button"><span aria-hidden="true">×</span><span className="sr-only">Stop taking out {text}</span></button>
              </li>
            ))}
          </ul>
        ) : null}
      </Section>
      <Section description="Chats in these projects can't be chosen, even with “Choose all”." isFlush={leftOut.length > 0} title="Projects left out">
        {leftOut.length === 0 ? <p className="hint">None. You can leave out a project from the past chats page.</p> : leftOut.map((project) => (
          <div className="row" key={project}>
            <span className="row-text"><span className="row-title">{folderName(project)}</span><span className="row-detail path">{folderPath(project)}</span></span>
            <Button isBusy={isBusy} kind="quiet" onClick={() => void change("/projects/leave-out", { leftOut: false, project })}>Allow</Button>
          </div>
        ))}
      </Section>
      {storage.isConnected ? (
        <Section description="Agents send files like AGENTS.md and CLAUDE.md, their notes about you and your list of skills. Traicer always keeps these out of the chat." title="Your agent's instructions">
          <CheckBox checked={agentInstructions === "on-request"} disabled={isBusy} onChange={(checked) => void change("/settings", { agentInstructions: checked ? "on-request" : "never" })}>
            Keep a separate locked copy in my storage, for a buyer who asks for it and signs terms I agreed to. If this is off, they're thrown away.
          </CheckBox>
        </Section>
      ) : null}
      {desktop ? (
        <Section title="This app">
          <div className="stack">
            <CheckBox checked={desktop.opensAtLogin} disabled={isBusy} onChange={(checked) => void change("/settings", { opensAtLogin: checked })}>Open Traicer when I sign in to this computer</CheckBox>
            <CheckBox checked={desktop.certificateTrusted} disabled={isBusy} onChange={(checked) => void change("/settings", { certificateTrusted: checked })}>
              Trust Traicer's own certificate, for tools that can only be recorded through a proxy. Most people don't need this.
            </CheckBox>
            <div className="split">
              <p>{update ? update.available ? `Version ${update.version ?? ""} is ready.` : "You have the newest version." : "Updates are checked for Traicer's signature before they're installed."}</p>
              <Button
                isBusy={isBusy}
                onClick={() => void run(async () => setUpdate(await post("/update", { action: update?.available ? "install" : "check" })))}
              >
                {update?.available ? "Install and restart" : "Check for updates"}
              </Button>
            </div>
          </div>
        </Section>
      ) : null}
      <Section title="On this computer">
        <div className="stack">
          <div className="split">
            <p>Saved traces you opened are kept unlocked for up to seven days, so they open faster.<br /><span className="hint">{plural(cache.entries, "trace")}, {size(cache.bytes)}</span></p>
            <Button disabled={cache.entries === 0} isBusy={isBusy} onClick={() => void change("/settings", { clearCache: true })}>Clear now</Button>
          </div>
          <p className="hint">Traicer {version}. {desktop
            ? <>Its keys are in this computer's password store, and its list of traces is in <code>{folderPath(folder)}</code>. Keep both: without them, your saved traces can't be unlocked.</>
            : <>Its settings are in <code>{folderPath(folder)}</code>. Keep that folder: without it, your saved traces can't be unlocked.</>} <OutsideLink name="docs">Read the guide</OutsideLink></p>
        </div>
      </Section>
    </div>
  );
}
