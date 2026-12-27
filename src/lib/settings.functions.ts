import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { messageFor, serviceFetch } from "./service";

export type DomainSettings = {
  vixsrcDomain: string;
  bingeapiDomain: string;
  anipmDomain?: string;
  animeworldDomain?: string;
};

function isValidPublicHostname(value: string): boolean {
  if (/[\s/:@?#[\]]/.test(value)) return false;
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      value,
    ) ||
    /^\d+(?:\.\d+){3}$/.test(value)
  ) {
    return false;
  }
  return (
    !value.endsWith(".local") &&
    !value.endsWith(".internal") &&
    !value.endsWith(".localhost") &&
    value !== "localhost"
  );
}

const domain = z
  .string()
  .trim()
  .min(1, "Domain is required")
  .max(253)
  .transform((value) =>
    value
      .replace(/^https?:\/\//i, "")
      .replace(/\/$/, "")
      .toLowerCase(),
  )
  .refine(
    isValidPublicHostname,
    "Enter a valid public domain name (IP addresses and local hosts are not allowed)",
  );

const optionalDomain = z
  .string()
  .trim()
  .max(253)
  .transform((value) =>
    value
      .replace(/^https?:\/\//i, "")
      .replace(/\/$/, "")
      .toLowerCase(),
  )
  .refine(
    (value) => value === "" || isValidPublicHostname(value),
    "Enter a valid public domain name or leave empty to disable",
  );

export const getDomainSettings = createServerFn({ method: "GET" }).handler(
  async (): Promise<DomainSettings> => serviceFetch<DomainSettings>("/settings/domains"),
);

export const updateDomainSettings = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        vixsrcDomain: domain,
        bingeapiDomain: optionalDomain.optional(),
        anipmDomain: optionalDomain.optional(),
        animeworldDomain: optionalDomain.optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<{ ok: boolean; message?: string }> => {
    try {
      await serviceFetch<DomainSettings>("/settings/domains", {
        method: "PUT",
        body: JSON.stringify(data),
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export type DomainCheckDetail = {
  checked: boolean;
  redirected: boolean;
  previousDomain?: string;
  currentDomain?: string;
  error?: string;
};

export type UpdatedDomainSummary = {
  id: string;
  label: string;
  previousDomain: string;
  currentDomain: string;
};

export type CheckRedirectResult = {
  checked: boolean;
  redirected: boolean;
  updatedDomains?: UpdatedDomainSummary[];
  previousDomain?: string;
  currentDomain?: string;
  previousVixsrcDomain?: string;
  currentVixsrcDomain?: string;
  previousBingeapiDomain?: string;
  currentBingeapiDomain?: string;
  previousAnipmDomain?: string;
  currentAnipmDomain?: string;
  previousAnimeworldDomain?: string;
  currentAnimeworldDomain?: string;
  sc?: DomainCheckDetail;
  vixsrc?: DomainCheckDetail;
  bingeapi?: DomainCheckDetail & { disabled?: boolean };
  anipm?: DomainCheckDetail & { disabled?: boolean };
  animeworld?: DomainCheckDetail & { disabled?: boolean };
  error?: string;
};

export const checkDomainRedirect = createServerFn({ method: "POST" }).handler(
  async (): Promise<CheckRedirectResult> => {
    try {
      return await serviceFetch<CheckRedirectResult>("/settings/domains/check-redirect", {
        method: "POST",
      });
    } catch (error) {
      return {
        checked: false,
        redirected: false,
        error: messageFor(error),
      };
    }
  },
);
