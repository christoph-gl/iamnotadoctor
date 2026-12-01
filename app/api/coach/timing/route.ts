import { NextResponse } from "next/server";
import { recordApiCallLog } from "@/lib/db";

export const dynamic = "force-dynamic";

const NUMBER_FIELDS = [
  "triggeredAtSeconds",
  "playAtSeconds",
  "playedAtSeconds",
  "lateBySeconds",
  "textMs",
  "ttsMs",
  "decodeMs",
  "waitMs",
  "totalMs",
  "textChars",
  "audioSeconds",
] as const;

function finiteOrNull(value: unknown) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 1000) / 1000
    : null;
}

/**
 * Browser-side timing of one spoken coach message: how long the text, the
 * speech audio and decoding took, how long the ready audio waited for its cue
 * time, and how late it started. The server only sees its own calls, so this
 * fills in the part the api_call_logs cannot measure.
 */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "JSON body is required." }, { status: 400 });

  const timing: Record<string, unknown> = {
    source: body.source === "scripted" || body.source === "ai" ? body.source : "unknown",
    outcome:
      body.outcome === "played" || body.outcome === "dropped" || body.outcome === "failed"
        ? body.outcome
        : "unknown",
  };
  for (const field of NUMBER_FIELDS) timing[field] = finiteOrNull(body[field]);

  recordApiCallLog({
    operation: "coach-speech-timing",
    provider: "browser",
    status: timing.outcome === "played" ? "success" : "error",
    durationMs: typeof timing.totalMs === "number" ? timing.totalMs : undefined,
    request: timing,
  });

  return NextResponse.json({ ok: true });
}
