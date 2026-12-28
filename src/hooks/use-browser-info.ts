import { useEffect, useState } from "react";

export type BrowserType = "chrome" | "firefox" | "edge" | "safari" | "opera" | "other";

export interface BrowserInfo {
  browser: BrowserType;
  isIos: boolean;
}

/** Detect the current browser from the user agent string. */
export function detectBrowser(): BrowserType {
  const ua = navigator.userAgent;
  if (/OPR|Opera/i.test(ua)) return "opera";
  if (/Edg/i.test(ua)) return "edge";
  if (/Firefox/i.test(ua)) return "firefox";
  if (/Chrome/i.test(ua) && !/Edg/i.test(ua)) return "chrome";
  if (/Safari/i.test(ua)) return "safari";
  return "other";
}

/** Detect iOS / iPadOS devices (all browsers on iOS run on Apple WebKit). */
export function detectIsIos(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  if (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) return true;
  return false;
}

/** React hook — browser detection runs client-side only to avoid SSR issues. */
export function useBrowserInfo(): BrowserInfo {
  const [browser, setBrowser] = useState<BrowserType>("other");
  const [isIos, setIsIos] = useState(false);

  useEffect(() => {
    setBrowser(detectBrowser());
    setIsIos(detectIsIos());
  }, []);

  return { browser, isIos };
}
