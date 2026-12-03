/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

// In-process Payment Gateway stand-in that answers GET /v1/defaults and records the session
// headers each call carried. It does not check them; the real gateway verifies the token and,
// for a key-bound token, the proof.

const STUB_DEFAULTS = {
  quote_selector: "0x0000000000000000000000000000000000000004",
  escrow_contract: "0x0000000000000000000000000000000000000001",
  fulfillment_proxy: "0x0000000000000000000000000000000000000003",
  fulfillment_verifier: {
    account: "0x0000000000000000000000000000000000000005",
    endpoint: "http://127.0.0.1/veri-fill",
  },
};

export interface StubCall {
  /** Method and path, e.g. `GET /v1/defaults`. */
  call: string;
  authorization: string | undefined;
  /** The DPoP proof the call carried, if any. */
  dpop: string | undefined;
}

export interface StubGateway {
  url: string;
  calls: () => StubCall[];
  close: () => Promise<void>;
}

export async function startStubGateway(): Promise<StubGateway> {
  const calls: StubCall[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    calls.push({
      call: `${req.method} ${url.pathname}`,
      authorization: req.headers.authorization,
      dpop: typeof req.headers.dpop === "string" ? req.headers.dpop : undefined,
    });
    const found = req.method === "GET" && url.pathname === "/v1/defaults";
    res.writeHead(found ? 200 : 404, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        found
          ? { chain_id: url.searchParams.get("chain_id") ?? "eip155:84532", ...STUB_DEFAULTS }
          : { code: "NOT_FOUND", message: `stub gateway serves no ${req.method} ${url.pathname}` },
      ),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls: () => calls.map((call) => ({ ...call })),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
