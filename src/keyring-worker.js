// Runs the optional OS keyring lookup off the main thread so a locked keyring
// waiting on an unlock prompt cannot hang the CLI (see auth.js).

import { parentPort, workerData } from "node:worker_threads";

let value = null;
try {
  const { Entry } = await import("@napi-rs/keyring"); // optional dependency
  value = new Entry(workerData.service, workerData.account).getPassword() ?? null;
} catch {
  value = null;
}
parentPort.postMessage(value);
