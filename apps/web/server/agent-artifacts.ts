// ABOUTME: Подключает входящие вложения и исходящие результаты к настроенным NATS.
// ABOUTME: Без отдельного URL использует прежнее соединение, не меняя Auth, timer и history.
import { connect, type NatsConnection } from "nats";
import { GatewayError, natsConnection } from "./gateway";

function brokerConnection(prefix: string, name: string, fallback: () => Promise<NatsConnection>) {
  let pending: Promise<NatsConnection> | undefined;

  return async function connection(): Promise<NatsConnection> {
    const servers = process.env[prefix + "_URL"];
    if (!servers) return fallback();
    const attempt = pending ??= connect({
      servers, name, timeout: 2000, maxReconnectAttempts: -1,
      user: process.env[prefix + "_USER"], pass: process.env[prefix + "_PASSWORD"],
      inboxPrefix: process.env[prefix + "_INBOX_PREFIX"] || "_INBOX." + name,
    });
    try {
      const nc = await attempt;
      if (nc.isClosed()) throw new GatewayError(503, "UNAVAILABLE");
      return nc;
    } catch (error) {
      if (pending === attempt) pending = undefined;
      throw error;
    }
  };
}

/** Входящие вложения используют отдельный брокер или основное соединение Web. */
export const agentArtifactsConnection = brokerConnection("AGENT_ARTIFACTS_NATS", "brai_web_agent_artifacts", natsConnection);

/** Без отдельного брокера результаты используют то же соединение, что входящие вложения. */
export const agentResultsConnection = brokerConnection("AGENT_RESULTS_NATS", "brai_web_agent_results", agentArtifactsConnection);
