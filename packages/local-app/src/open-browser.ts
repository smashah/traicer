/** Opens an address in the person's own browser. */
export const openInBrowser = (url: string): void => {
  const command = process.platform === "darwin"
    ? ["open", url]
    : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : ["xdg-open", url];
  try {
    Bun.spawn(command, { stderr: "ignore", stdin: "ignore", stdout: "ignore" }).unref();
  } catch {
    // The address is shown as well, so a missing opener isn't a failure.
  }
};
