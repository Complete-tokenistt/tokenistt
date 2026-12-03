import type { Metadata } from "next";
import { cliGatewayUrl } from "@/lib/cli-connection";
import BrowserApproval from "./approval";

export const metadata: Metadata = { title: "Connect Tokenistt CLI", referrer: "origin" };

export default async function CliConnectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { port, state, gateway, device } = await searchParams;
  const expectedGateway = cliGatewayUrl();
  const portNumber = typeof port === "string" && /^\d{1,5}$/.test(port) ? Number(port) : 0;
  const valid = portNumber > 1023 && portNumber <= 65535 &&
    typeof state === "string" && /^[a-f0-9]{64}$/.test(state);
  if (!valid || gateway !== expectedGateway) {
    return <section className="card" style={{ maxWidth: 560, padding: 20 }}>
      <h2>CLI authorization unavailable</h2>
      <p>{valid ? "This dashboard uses a different gateway." : "Open the authorization link printed by the CLI."}</p>
      {valid && <p>Run <code>tokenistt --api-url {expectedGateway} login</code> to connect here.</p>}
    </section>;
  }

  return <BrowserApproval port={portNumber} state={state} gateway={expectedGateway}
    device={typeof device === "string" ? device.slice(0, 60).replace(/[\x00-\x1f\x7f]/g, "") : "this computer"} />;
}
