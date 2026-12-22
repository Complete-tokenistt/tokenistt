export function cliGatewayUrl(): string {
  return (process.env.PUBLIC_GATEWAY_URL || process.env.GATEWAY_URL || "http://localhost:3000").replace(/\/+$/, "");
}
