import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

/** Starts the Express app on a random free port and returns helpers to call it with fetch(). */
export const startTestServer = async () => {
  const { default: app } = await import("../../src/app.js");
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
};
