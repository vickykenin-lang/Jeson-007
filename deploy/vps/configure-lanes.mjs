#!/usr/bin/env node
/**
 * Save the two R15 lane keys for the lane server (Dyson's door into Jeson-007).
 *
 *   sudo node deploy/vps/configure-lanes.mjs
 *
 * The Founder makes both keys himself (each at least 32 characters, for example from a password
 * manager) and enters the same two on Direct Founder Controls: "r15-lane" and "r15-verifier".
 * This script asks for them without showing them, checks them, and writes
 * /etc/jeson-007/r15-lanes.env (root only, 0600). It never prints a key.
 */
import fs from "fs";
import path from "path";
import readline from "readline";

const FILE = "/etc/jeson-007/r15-lanes.env";
const MIN = 32;

function askHidden(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = rl._writeToOutput.bind(rl);
    let muted = false;
    rl._writeToOutput = (str) => {
      if (!muted) write(str);
    };
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer.trim());
    });
    muted = true;
  });
}

const valid = (k) => k.length >= MIN && /^[\x21-\x7e]+$/.test(k);

const lane = await askHidden(`R15 lane key (same as DFC "r15-lane", ${MIN}+ characters, hidden): `);
const verifier = await askHidden(`R15 verifier key (same as DFC "r15-verifier", ${MIN}+ characters, hidden): `);
if (!valid(lane) || !valid(verifier)) {
  console.error(`Not saved: each key must be at least ${MIN} printable characters with no spaces.`);
  process.exit(1);
}
if (lane === verifier) {
  console.error("Not saved: the two keys must be different.");
  process.exit(1);
}
fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
fs.writeFileSync(FILE, `R15_LANE_KEY=${lane}\nR15_VERIFIER_KEY=${verifier}\n`, { mode: 0o600 });
fs.chmodSync(FILE, 0o600);
console.log(`Saved both keys to ${FILE} (root only). Next: systemctl enable --now automaton-lanes`);
