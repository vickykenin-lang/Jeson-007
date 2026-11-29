/**
 * Dyson's control state for R15 (STOP / PAUSE / RESUME from the Founder on Direct Founder
 * Controls, carried by Dyson's Control lane).
 *
 * The lane server (src/dyson/lane-server.ts) writes it; the agent loop and every child trader
 * read it before each turn. It lives in a file so that a STOP survives a restart of the agent,
 * the lane server or the machine. Children run with their own HOME, so the parent passes the
 * file's path to them in AUTOMATON_CONTROL_FILE: one STOP halts the whole family.
 *
 * Missing file = running (Dyson has never sent anything). A file that exists but cannot be
 * read or parsed = stopped: a damaged kill switch must fail closed, never open.
 */

import fs from "fs";
import path from "path";
import { getAutomatonDir } from "../identity/wallet.js";

export type ControlMode = "running" | "paused" | "stopped";

export interface ControlRecord {
  mode: ControlMode;
  since: string;
  commandId: string | null;
  receivedAt: string;
}

export const CONTROL_FILE_ENV = "AUTOMATON_CONTROL_FILE";
const MODES: readonly ControlMode[] = ["running", "paused", "stopped"];

export function controlFilePath(): string {
  return process.env[CONTROL_FILE_ENV] || path.join(getAutomatonDir(), "dyson-control.json");
}

export function readControl(file: string = controlFilePath()): ControlRecord {
  if (!fs.existsSync(file)) {
    return { mode: "running", since: "", commandId: null, receivedAt: "" };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!MODES.includes(raw?.mode)) throw new Error("unknown mode");
    return {
      mode: raw.mode,
      since: String(raw.since ?? ""),
      commandId: raw.commandId ? String(raw.commandId) : null,
      receivedAt: String(raw.receivedAt ?? ""),
    };
  } catch {
    return { mode: "stopped", since: "", commandId: null, receivedAt: "" };
  }
}

/** True when the agent may take a turn. */
export function controlAllowsTurns(file?: string): boolean {
  return readControl(file).mode === "running";
}

/** Atomic write (temp file + rename), owner-only permissions. */
export function writeControl(record: ControlRecord, file: string = controlFilePath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
