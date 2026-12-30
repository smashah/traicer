export type Theme = "dark" | "light" | "system";
const KEY = "traicer.theme";

export const readTheme = (): Theme => {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === "dark" || saved === "light" ? saved : "system";
  } catch {
    return "system";
  }
};
export const applyTheme = (theme: Theme): void => {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
};
export const saveTheme = (theme: Theme): void => {
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    // It still applies until the window closes.
  }
  applyTheme(theme);
};
