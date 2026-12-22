import { NextResponse } from "next/server";

function retiredIngest() {
  return NextResponse.json(
    { error: { message: "Dashboard expense-scan import is unavailable. Use the scanner's local JSON or JSONL exports." } },
    { status: 410 },
  );
}

export const GET = retiredIngest;
export const POST = retiredIngest;
