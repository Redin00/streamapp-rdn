import { createServerFn } from "@tanstack/react-start";
import { deleteCookie, getRequestProtocol, setCookie } from "@tanstack/react-start/server";
import { z } from "zod";

import type { AccountRow, LoginResult, MutationResult, Profile, Viewer } from "./auth/types";
import { ServiceError, SESSION_COOKIE, SESSION_MAX_AGE, messageFor, serviceFetch } from "./service";

// The flags have to match on the way out, or the browser keeps the cookie.
function getCookieOptions() {
  const override = process.env["SC_COOKIE_SECURE"]?.trim().toLowerCase();
  let secure: boolean;
  if (override === "true" || override === "1") {
    secure = true;
  } else if (override === "false" || override === "0") {
    secure = false;
  } else {
    try {
      secure = getRequestProtocol({ xForwardedProto: true }) === "https";
    } catch {
      secure = process.env["NODE_ENV"] === "production";
    }
  }
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    secure,
  };
}

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Pick a colour");
const name = z.string().trim().min(1, "Pick a name").max(40, "Keep it under 40 characters");
const password = z.string().min(6, "At least 6 characters").max(200);

const DEFAULT_COLOR = "#6366f1";

function loginFailure(error: unknown): LoginResult {
  const detail = error instanceof ServiceError ? error : undefined;
  return {
    ok: false,
    message: messageFor(error),
    retryAfter: detail?.retryAfter,
    attemptsLeft: detail?.attemptsLeft,
  };
}

function isServiceReachableError(error: unknown): boolean {
  return error instanceof ServiceError && error.status > 0;
}

export const getProfiles = createServerFn({ method: "GET" }).handler(
  async (): Promise<Profile[] | null> => {
    try {
      return await serviceFetch<Profile[]>("/auth/profiles");
    } catch {
      return null;
    }
  },
);

export const login = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({ accountId: z.number().int().positive(), password: z.string().min(1).max(200) })
      .parse(data),
  )
  .handler(async ({ data }): Promise<LoginResult> => {
    try {
      const result = await serviceFetch<{ token: string; account: Viewer }>("/auth/login", {
        method: "POST",
        body: JSON.stringify(data),
      });
      // httpOnly, so no script running in the page can lift the session token.
      setCookie(SESSION_COOKIE, result.token, { ...getCookieOptions(), maxAge: SESSION_MAX_AGE });
      return { ok: true, viewer: result.account };
    } catch (error) {
      if (isServiceReachableError(error)) {
        return loginFailure(error);
      }
      return loginFailure(new ServiceError(503, "Authentication service unavailable"));
    }
  });

export const registerAccount = createServerFn({ method: "POST" })
  .validator((data) => z.object({ name, password }).parse(data))
  .handler(async ({ data }): Promise<MutationResult<Profile>> => {
    try {
      const account = await serviceFetch<Profile>("/auth/register", {
        method: "POST",
        body: JSON.stringify(data),
      });
      return { ok: true, data: { ...account, locked: false } };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const logout = createServerFn({ method: "POST" }).handler(
  async (): Promise<{ ok: true }> => {
    try {
      await serviceFetch<void>("/auth/logout", { method: "POST" });
    } catch {
      // A token the service already forgot still has to leave the browser.
    }
    deleteCookie(SESSION_COOKIE, getCookieOptions());
    return { ok: true };
  },
);

/** `null` covers an expired token, a revoked one, a missing session, or a service that is down. */
export const getViewer = createServerFn({ method: "GET" }).handler(
  async (): Promise<Viewer | null> => {
    try {
      return await serviceFetch<Viewer>("/auth/me");
    } catch (error) {
      if (error instanceof ServiceError && error.status === 401) {
        deleteCookie(SESSION_COOKIE, getCookieOptions());
      }
      return null;
    }
  },
);

export const listAccounts = createServerFn({ method: "GET" }).handler(
  async (): Promise<AccountRow[]> => {
    return serviceFetch<AccountRow[]>("/accounts");
  },
);

export const createAccount = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        name,
        password,
        role: z.enum(["admin", "member"]).optional().default("member"),
        color: color.optional(),
        profilePicture: z.string().url().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<AccountRow>> => {
    try {
      const account = await serviceFetch<AccountRow>("/accounts", {
        method: "POST",
        body: JSON.stringify({ ...data, color: data.color ?? DEFAULT_COLOR }),
      });
      return { ok: true, data: account };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const updateAccount = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        id: z.number().int().positive(),
        name: name.optional(),
        role: z.enum(["admin", "member"]).optional(),
        color: color.optional(),
        profilePicture: z.string().url().optional(),
        unlock: z.boolean().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<AccountRow>> => {
    const { id, ...patch } = data;
    try {
      const account = await serviceFetch<AccountRow>(`/accounts/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      return { ok: true, data: account };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const changeOwnPassword = createServerFn({ method: "POST" })
  .validator((data) => z.object({ password }).parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<void>("/auth/me/password", {
        method: "POST",
        body: JSON.stringify({ password: data.password }),
      });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

async function uploadPicture(
  uploadPath: string,
  urlPath: string,
  picture: string | File | undefined,
): Promise<MutationResult<{ id: number; profilePicture?: string }>> {
  try {
    if (picture instanceof File) {
      const form = new FormData();
      form.append("file", picture);
      const result = await serviceFetch<{ id: number; profilePicture: string }>(uploadPath, {
        method: "POST",
        body: form,
      });
      return { ok: true, data: result };
    }
    if (typeof picture === "string" && picture.startsWith("data:image/")) {
      const resp = await fetch(picture);
      const blob = await resp.blob();
      const form = new FormData();
      form.append("file", blob, "profile.png");
      const result = await serviceFetch<{ id: number; profilePicture: string }>(uploadPath, {
        method: "POST",
        body: form,
      });
      return { ok: true, data: result };
    }
    if (typeof picture === "string" && picture) {
      const result = await serviceFetch<{ id: number; profilePicture: string }>(urlPath, {
        method: "POST",
        body: JSON.stringify({ picture }),
      });
      return { ok: true, data: result };
    }
    if (picture === "") {
      const result = await serviceFetch<{ id: number; profilePicture: string }>(urlPath, {
        method: "POST",
        body: JSON.stringify({ picture: null }),
      });
      return { ok: true, data: result };
    }
    return { ok: false, message: "No picture provided" };
  } catch (error) {
    return { ok: false, message: messageFor(error) };
  }
}

export const changeProfilePicture = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        picture: z
          .union([
            z.string().url().optional(),
            z.string().optional(),
            z.instanceof(File).optional(),
          ])
          .optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<{ id: number; profilePicture?: string }>> =>
    uploadPicture("/auth/me/picture/upload", "/auth/me/picture", data.picture),
  );

export const setAccountPicture = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        accountId: z.number().int().positive(),
        picture: z
          .union([
            z.string().url().optional(),
            z.string().optional(),
            z.instanceof(File).optional(),
          ])
          .optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<{ id: number; profilePicture?: string }>> =>
    uploadPicture(
      `/accounts/${data.accountId}/picture/upload`,
      `/accounts/${data.accountId}/picture`,
      data.picture,
    ),
  );

export const resetPassword = createServerFn({ method: "POST" })
  .validator((data) => z.object({ id: z.number().int().positive(), password }).parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<{ id: number; name: string }>(`/accounts/${data.id}/password`, {
        method: "POST",
        body: JSON.stringify({ password: data.password }),
      });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const deleteAccount = createServerFn({ method: "POST" })
  .validator((data) => z.object({ id: z.number().int().positive() }).parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<void>(`/accounts/${data.id}`, { method: "DELETE" });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

/** Admin-only: wipe every account's watch history. */
export const clearAllHistory = createServerFn({ method: "POST" }).handler(
  async (): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<void>("/history/clear-all", { method: "DELETE" });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  },
);

/** Admin-only: wipe every account's saved library. */
export const clearAllLibrary = createServerFn({ method: "POST" }).handler(
  async (): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<void>("/library/clear-all", { method: "DELETE" });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  },
);
