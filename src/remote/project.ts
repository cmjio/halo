/**
 * How a project says what its `Halo(...)` tools reach: halo.json `remotes` and `environment`,
 * and the pins in halo.lock. One place builds the runtime's settings from them, so the CLI and
 * `halo serve` agree.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ValidateOptions } from "../parser/validate.js";
import type { A2aPins } from "../a2a/types.js";
import { readA2aPins, readRemotes } from "../registry/lockfile.js";
import type { RuntimeConfig } from "../runtime/runtime.js";
import type { RemotesConfig, RemotesLock } from "./types.js";

interface RemoteSettings {
  remotes?: RemotesConfig;
  environment?: string;
  discovery?: { instance?: { name?: string } };
}

/** The settings halo.json holds for remotes, or none when the file is missing or isn't JSON (other code reports that). */
export function readRemoteSettings(root: string): RemoteSettings {
  const file = join(root, "halo.json");
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as RemoteSettings;
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

/** A value written `Env.NAME` reads that variable; anything else is itself. */
export function envValue(value: string | undefined, env: Record<string, string | undefined>): string | undefined {
  if (value === undefined) return undefined;
  const m = /^Env\.([A-Za-z_]\w*)$/.exec(value.trim());
  return m ? env[m[1]!] : value;
}

/** The environment this instance runs in: halo.json `environment`, else HALO_ENV, else none. */
export function environmentOf(settings: Pick<RemoteSettings, "environment">, env: Record<string, string | undefined>): string | undefined {
  return envValue(settings.environment, env) || env.HALO_ENV || undefined;
}

/** What `halo validate` needs to know about remotes: the names halo.json has, and the pins in halo.lock (of Halo instances and of A2A agents). */
export function remoteValidateOptions(root: string): NonNullable<ValidateOptions["remotes"]> {
  const settings = readRemoteSettings(root);
  const remotes = (settings.remotes && typeof settings.remotes === "object" ? settings.remotes : {}) as RemotesConfig;
  let pins: RemotesLock = {};
  let a2a: A2aPins = {};
  try {
    pins = readRemotes(root);
    a2a = readA2aPins(root);
  } catch {}
  return { names: Object.keys(remotes), environments: [...new Set(Object.values(remotes).flatMap((e) => Object.keys(e ?? {})))], pins, a2a };
}

/**
 * The runtime settings for `Halo(...)` and `A2A(...)` tools in the project at `root`: the pins are
 * read from halo.lock each time they are used, so `halo remote lock` and `halo a2a lock` take
 * effect without a restart.
 */
export function remoteRuntimeConfig(root: string, env: Record<string, string | undefined> = Bun.env): Pick<RuntimeConfig, "remotes" | "a2a" | "instance"> {
  const settings = readRemoteSettings(root);
  return {
    remotes: { lock: () => readRemotes(root), remotes: settings.remotes, environment: environmentOf(settings, env) },
    a2a: { lock: () => readA2aPins(root) },
    ...(settings.discovery?.instance?.name ? { instance: settings.discovery.instance.name } : {}),
  };
}
