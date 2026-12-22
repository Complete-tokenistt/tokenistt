import { NextResponse } from "next/server";
import { cliGatewayUrl } from "@/lib/cli-connection";

export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json({ protocol: "tokenistt-cli-loopback-v1", gateway: cliGatewayUrl() }, {
    headers: { "Cache-Control": "no-store" },
  });
}
