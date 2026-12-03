import type { ConnectionOptions } from "bunqueue/client";

/** How a service reaches the bunqueue broker. */
export interface BrokerConnection {
  host: string;
  port: number;
  token: string;
}

/** Reads BUNQUEUE_HOST, BUNQUEUE_PORT and BUNQUEUE_TOKEN. The token is required. */
export function brokerConnectionFromEnv(env: Record<string, string | undefined>): BrokerConnection {
  const token = env.BUNQUEUE_TOKEN?.trim();
  if (!token) throw new Error("BUNQUEUE_TOKEN is required.");
  const port = Number(env.BUNQUEUE_PORT ?? "6789");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("BUNQUEUE_PORT must be a port number.");
  }
  return { host: env.BUNQUEUE_HOST?.trim() || "127.0.0.1", port, token };
}

export function toConnectionOptions(connection: BrokerConnection): ConnectionOptions {
  return { host: connection.host, port: connection.port, token: connection.token };
}
