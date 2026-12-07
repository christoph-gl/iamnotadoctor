import {
  generateObject,
  type ModelMessage,
  getOpenRouterModel,
  openRouterApiKey,
  openRouterDefaultModel,
  parseProviderList,
  parseReasoningEffort,
} from "@/lib/llm-calls-env";
import { z } from "zod";
import { NextResponse } from "next/server";
import type { LiveCoachCommand } from "@/lib/live-coach-command";
import { makeLiveCoachCommandId } from "@/lib/live-coach-command";

export const dynamic = "force-dynamic";

const liveCoachApiKey = process.env.LIVE_COACH_API_KEY || openRouterApiKey;

const liveCoachModelName =
  process.env.LIVE_COACH_MODEL || openRouterDefaultModel;

const liveCoachModel = getOpenRouterModel(liveCoachModelName);

// Optional hidden reasoning for the coach (minimal, low, medium or high).
// Reasoning tokens count toward max_tokens, so the output limit grows with it.
const liveCoachReasoningEffort = parseReasoningEffort(process.env.LIVE_COACH_REASONING_EFFORT);
// Providers to skip for the coach, e.g. "wafer,baidu": on ~deepseek/deepseek-flash-latest
// these two produced run-on text with leaked notes in 7 of 8 test replies.
const liveCoachIgnoreProviders = parseProviderList(process.env.LIVE_COACH_IGNORE_PROVIDERS);
const reasoningTokenAllowance = liveCoachReasoningEffort ? 4_000 : 0;

const liveCoachTimeoutMs = Math.min(
  30_000,
  Math.max(1_000, Number(process.env.LIVE_COACH_TIMEOUT_MS || 8_000))
);
const fixedTrackCoachTimeoutMs = Math.min(
  30_000,
  Math.max(liveCoachTimeoutMs, Number(process.env.FIXED_TRACK_COACH_TIMEOUT_MS || 15_000))
);
const adaptiveCoachTimeoutMs = Math.min(
  30_000,
  Math.max(liveCoachTimeoutMs, Number(process.env.ADAPTIVE_COACH_TIMEOUT_MS || 15_000))
);
const adaptiveVoiceCoachTimeoutMs = Math.min(
  90_000,
  Math.max(
    adaptiveCoachTimeoutMs,
    Number(process.env.ADAPTIVE_VOICE_COACH_TIMEOUT_MS || 45_000)
  )
);

const RiderCueSchema = z
  .string()
  .min(1)
  .max(360)
  .describe("One rider-facing coaching comment, at most 2 short complete sentences. Never repeat a sentence or phrase.");

const ActionReasonSchema = z
  .string()
  .max(120)
  .optional()
  .describe("Brief internal reason for the chosen action.");

const LiveCoachActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("none"),
    reason: ActionReasonSchema.describe("Brief internal reason for taking no action."),
  }),
  z.object({
    action: z.literal("send_message"),
    text: RiderCueSchema.describe("Short rider-facing cue to display when action is send_message."),
    reason: ActionReasonSchema,
    speak: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("set_erg_watts"),
    watts: z
      .number()
      .describe("ERG target watts to apply immediately when action is set_erg_watts."),
    text: RiderCueSchema.optional().describe("Short rider-facing explanation to display when this changes trainer load."),
    reason: ActionReasonSchema,
  }),
  z.object({
    action: z.literal("set_resistance"),
    percent: z
      .number()
      .describe("Resistance percent from 0 to 100 when action is set_resistance."),
    text: RiderCueSchema.optional().describe("Short rider-facing explanation to display when this changes trainer load."),
    reason: ActionReasonSchema,
  }),
  z.object({
    action: z.literal("set_workout_plan"),
    leadSeconds: z
      .number()
      .optional()
      .describe("Delay before a workout-plan splice takes effect."),
    blocks: z
      .array(
        z.object({
          durationSeconds: z.number(),
          targetPower: z.number(),
        })
      )
      .min(1)
      .describe("Upcoming workout blocks that replace the current remaining workout plan."),
    text: RiderCueSchema.optional().describe("Short rider-facing explanation to display when this changes the adaptive plan."),
    reason: ActionReasonSchema,
  }),
  z.object({
    action: z.literal("update_adaptive_ride"),
    label: z.string().max(80).optional(),
    durationMinutes: z.number().optional(),
    feedbackIntervalMinutes: z.number().optional(),
    prompt: z
      .string()
      .max(500)
      .optional()
      .describe("Updated adaptive ride goal for future coach checks."),
    riderText: z
      .string()
      .max(500)
      .optional()
      .describe("Compact summary of the rider's latest adaptive instruction."),
    blocks: z
      .array(
        z.object({
          durationSeconds: z.number(),
          targetPower: z.number(),
        })
      )
      .optional()
      .describe("Optional immediate plan blocks to apply after updating the adaptive goal."),
    text: RiderCueSchema.optional().describe("Short rider-facing confirmation."),
    reason: ActionReasonSchema,
  }),
]);

const WorkoutPlanEditSchema = z.object({
  leadSeconds: z
    .number()
    .optional()
    .describe("Delay before the workout-plan splice takes effect."),
  blocks: z
    .array(
      z.object({
        durationSeconds: z.number(),
        targetPower: z.number(),
      })
    )
    .describe("Upcoming workout blocks that replace the current remaining workout plan."),
  reason: ActionReasonSchema.describe("Brief internal reason for the workout edit."),
});

function clampNumber(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function toCommand(action: z.infer<typeof LiveCoachActionSchema>): LiveCoachCommand | null {
  const reason = action.reason?.trim() || "Live coach check";

  if (action.action === "send_message") {
    const text = action.text?.trim();
    if (!text) return null;
    return {
      id: makeLiveCoachCommandId(),
      type: "send_message",
      text,
      speak: action.speak,
      reason,
    };
  }

  if (action.action === "set_erg_watts" && typeof action.watts === "number") {
    return {
      id: makeLiveCoachCommandId(),
      type: "set_erg_watts",
      watts: clampNumber(action.watts, 50, 500),
      reason,
    };
  }

  if (action.action === "set_resistance" && typeof action.percent === "number") {
    return {
      id: makeLiveCoachCommandId(),
      type: "set_resistance",
      percent: clampNumber(action.percent, 0, 100),
      reason,
    };
  }

  if (action.action === "set_workout_plan" && action.blocks?.length) {
    const blocks = action.blocks.slice(0, 30).map((block) => ({
      durationSeconds: clampNumber(block.durationSeconds, 30, 600),
      targetPower: clampNumber(block.targetPower, 50, 500),
    }));

    return {
      id: makeLiveCoachCommandId(),
      type: "set_workout_plan",
      horizonSeconds: Math.min(
        30 * 60,
        Math.max(
          60,
          blocks.reduce((total, block) => total + block.durationSeconds, 0)
        )
      ),
      leadSeconds: clampNumber(action.leadSeconds ?? 5, 0, 60),
      blocks,
      reason,
    };
  }

  if (action.action === "update_adaptive_ride") {
    return null;
  }

  return null;
}

function getRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function isTimeoutError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    const record = getRecord(current);
    const message =
      current instanceof Error
        ? current.message
        : typeof record?.message === "string"
          ? record.message
          : "";
    const name =
      current instanceof Error
        ? current.name
        : typeof record?.name === "string"
          ? record.name
          : "";

    if (
      name === "TimeoutError" ||
      name === "AbortError" ||
      (typeof record?.code === "string" && record.code === "ABORT_ERR") ||
      (typeof record?.code === "number" && record.code === 20) ||
      message.toLowerCase().includes("timeout") ||
      message.toLowerCase().includes("aborted") ||
      message.toLowerCase().includes("aborted due to timeout")
    ) {
      return true;
    }

    current = record?.cause;
    if (!current) return false;
  }

  return false;
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeRiderCue(value: unknown) {
  if (typeof value !== "string") return undefined;

  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;

  const maxLength = 360;
  if (normalized.length <= maxLength) return normalized;

  const clipped = normalized.slice(0, maxLength);
  const sentenceEnd = Math.max(
    clipped.lastIndexOf("."),
    clipped.lastIndexOf("!"),
    clipped.lastIndexOf("?")
  );

  return (sentenceEnd > 120 ? clipped.slice(0, sentenceEnd + 1) : clipped).trim();
}

function sanitizeLiveCoachAction(action: z.infer<typeof LiveCoachActionSchema>) {
  if ("text" in action) {
    const text = sanitizeRiderCue(action.text);
    if (text) return { ...action, text };
  }

  return action;
}

function describeAppliedAdaptiveAction(action: z.infer<typeof LiveCoachActionSchema>) {
  if (action.action === "set_workout_plan" && action.blocks.length > 0) {
    const blocks = action.blocks.slice(0, 30).map((block) => ({
      durationSeconds: clampNumber(block.durationSeconds, 30, 600),
      targetPower: clampNumber(block.targetPower, 50, 500),
    }));
    const durationMinutes = Math.max(
      1,
      Math.round(blocks.reduce((total, block) => total + block.durationSeconds, 0) / 60)
    );
    const targets = blocks.map((block) => block.targetPower);
    const minTarget = Math.min(...targets);
    const maxTarget = Math.max(...targets);
    const targetText =
      minTarget === maxTarget ? `${minTarget} watts` : `${minTarget} to ${maxTarget} watts`;

    return {
      ...action,
      text: `Updated the next ${durationMinutes} minutes with targets from ${targetText}.`,
    };
  }

  if (action.action === "update_adaptive_ride") {
    const details: string[] = [];
    if (typeof action.durationMinutes === "number") {
      details.push(`${clampNumber(action.durationMinutes, 10, 240)} minutes total`);
    }
    if (action.blocks?.length) {
      const targets = action.blocks.map((block) => clampNumber(block.targetPower, 50, 500));
      const minTarget = Math.min(...targets);
      const maxTarget = Math.max(...targets);
      details.push(minTarget === maxTarget ? `${minTarget} watts next` : `${minTarget}-${maxTarget} watts next`);
    }
    if (details.length > 0) {
      return { ...action, text: `Adaptive ride updated: ${details.join(", ")}.` };
    }
  }

  return action;
}

function enableSpeechForFixedTrack(
  action: z.infer<typeof LiveCoachActionSchema>,
  intent: "adaptive_plan" | "adaptive_instruction" | "periodic_ride_check" | "ride_start_summary" | "coach_check"
) {
  if (
    (intent === "ride_start_summary" || intent === "periodic_ride_check") &&
    action.action === "send_message"
  ) {
    return { ...action, speak: true };
  }

  return action;
}

function planEditToAction(plan: z.infer<typeof WorkoutPlanEditSchema>) {
  return {
    action: "set_workout_plan" as const,
    leadSeconds: plan.leadSeconds ?? 0,
    blocks: plan.blocks,
    reason: plan.reason || "Workout plan edited by live coach.",
  };
}

function compactNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

function compactString(value: unknown, maxLength = 220) {
  return typeof value === "string" ? value.slice(0, maxLength) : null;
}

function compactConversationHistory(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(-6)
    .map((turn) => {
      const record = getRecord(turn);
      if (!record) return null;
      const role = record.role === "assistant" ? "assistant" : "user";
      return {
        role,
        text: compactString(record.text, 180),
        command: compactString(record.command, 80),
        execution:
          record.execution === "applied" ||
          record.execution === "failed" ||
          record.execution === "none"
            ? record.execution
            : undefined,
      };
    })
    .filter(Boolean);
}

function compactWorkout(value: unknown) {
  const workout = getRecord(value);
  if (!workout) return null;
  const blocks = Array.isArray(workout.remainingBlocks)
    ? workout.remainingBlocks
        .slice(0, 30)
        .map((block) => {
          const record = getRecord(block);
          if (!record) return null;
          return {
            offsetSeconds: compactNumber(record.offsetSeconds),
            durationSeconds: compactNumber(record.durationSeconds),
            targetPower: compactNumber(record.targetPower),
            isCurrent: Boolean(record.isCurrent),
          };
        })
        .filter(Boolean)
    : [];

  return {
    workoutName: compactString(workout.workoutName, 120),
    isPlaying: Boolean(workout.isPlaying),
    elapsedSeconds: compactNumber(workout.elapsedSeconds),
    remainingSeconds: compactNumber(workout.remainingSeconds),
    currentTargetPower: compactNumber(workout.currentTargetPower),
    currentBlockDurationSeconds: compactNumber(workout.currentBlockDurationSeconds),
    currentBlockElapsedSeconds: compactNumber(workout.currentBlockElapsedSeconds),
    remainingBlocks: blocks,
    truncated: Boolean(workout.truncated),
  };
}

function compactIntent(value: unknown) {
  const intent = getRecord(value);
  if (!intent) return null;
  return {
    category: compactString(intent.category, 40),
    label: compactString(intent.label, 160),
    heartRateExpectation: compactString(intent.heartRateExpectation, 500),
    successCriteria: compactString(intent.successCriteria, 300),
  };
}

/** Says in words who holds the power right now, so cues fit the trainer mode. */
function describeTrainerControl(value: unknown) {
  const mode = getRecord(value);
  if (mode?.type === "erg") {
    return {
      mode: "erg",
      ergTargetWatts: compactNumber(mode.watts),
      powerHeldBy: "trainer",
      note: "ERG: the trainer sets the power; the rider rides exactly the target. Announce target changes as the trainer's doing (\"the trainer takes you to 250 W\"), never as a number the rider must reach. The rider controls cadence and form.",
    };
  }
  if (mode?.type === "resistance") {
    return {
      mode: "resistance",
      resistancePercent: compactNumber(mode.level),
      powerHeldBy: "rider",
      note: "Resistance: the trainer sets a fixed resistance and the rider makes the power through effort, cadence and gearing.",
    };
  }
  return {
    mode: "none",
    powerHeldBy: "rider",
    note: "No trainer control active: the rider makes the power.",
  };
}

function compactSnapshot(value: unknown) {
  const snapshot = getRecord(value);
  if (!snapshot) return null;
  const latestSample = getRecord(snapshot.latestSample);
  const riderProfile = getRecord(snapshot.riderProfile);
  const fourDP = getRecord(riderProfile?.fourDP);
  const rolling = getRecord(snapshot.rolling);
  const adaptiveRideIntent = getRecord(snapshot.adaptiveRideIntent);
  const workoutContext = getRecord(snapshot.workoutContext);
  const coachCue = getRecord(snapshot.coachCue);
  const rollingSnapshots = Array.isArray(rolling?.snapshots)
    ? rolling.snapshots
        .slice(-20)
        .map((item) => {
          const record = getRecord(item);
          if (!record) return null;
          return {
            offsetSeconds: compactNumber(record.offsetSeconds),
            durationSeconds: compactNumber(record.durationSeconds),
            avgPowerW: compactNumber(record.avgPowerW),
            avgCadenceRpm: compactNumber(record.avgCadenceRpm),
            avgHeartRateBpm: compactNumber(record.avgHeartRateBpm),
            targetPower: compactNumber(record.targetPower),
            hrZone: compactString(record.hrZone, 80),
          };
        })
        .filter(Boolean)
    : [];
  const rideSoFar = getRecord(rolling?.rideSoFar);

  return {
    generatedAtIso: compactString(snapshot.generatedAtIso, 40),
    connectionState: compactString(snapshot.connectionState, 40),
    hrConnectionState: compactString(snapshot.hrConnectionState, 40),
    activeTrainerMode: snapshot.activeTrainerMode ?? null,
    adaptivePlanHorizonSeconds: compactNumber(snapshot.adaptivePlanHorizonSeconds),
    adaptiveRideIntent: adaptiveRideIntent
      ? {
          presetId: compactString(adaptiveRideIntent.presetId, 40),
          label: compactString(adaptiveRideIntent.label, 80),
          durationMinutes: compactNumber(adaptiveRideIntent.durationMinutes),
          feedbackIntervalMinutes: compactNumber(adaptiveRideIntent.feedbackIntervalMinutes),
          prompt: compactString(adaptiveRideIntent.prompt, 500),
          riderText: compactString(adaptiveRideIntent.riderText, 500),
        }
      : null,
    workoutName: compactString(snapshot.workoutName, 120),
    workoutContext: workoutContext
      ? {
          kind: compactString(workoutContext.kind, 40),
          trainerMode: compactString(workoutContext.trainerMode, 40),
          coachInstructions: compactString(workoutContext.coachInstructions, 1_200),
          description: compactString(workoutContext.description, 400),
          intent: compactIntent(workoutContext.intent),
        }
      : null,
    trainerControl: describeTrainerControl(snapshot.activeTrainerMode),
    coachCue: coachCue
      ? {
          atSeconds: compactNumber(coachCue.atSeconds),
          focus: compactString(coachCue.focus, 300),
        }
      : null,
    latestSample: latestSample
      ? {
          powerW: compactNumber(latestSample.powerW),
          cadenceRpm: compactNumber(latestSample.cadenceRpm),
          heartRateBpm: compactNumber(latestSample.heartRateBpm),
        }
      : null,
    rolling: rolling
      ? {
          sampleWindowSeconds: compactNumber(rolling.sampleWindowSeconds),
          rideSoFar: rideSoFar
            ? {
                elapsedSeconds: compactNumber(rideSoFar.elapsedSeconds),
                avgPowerW: compactNumber(rideSoFar.avgPowerW),
                avgCadenceRpm: compactNumber(rideSoFar.avgCadenceRpm),
                avgHeartRateBpm: compactNumber(rideSoFar.avgHeartRateBpm),
              }
            : null,
          snapshots: rollingSnapshots,
        }
      : null,
    currentHrZone: snapshot.currentHrZone ?? null,
    riderProfile: riderProfile
      ? {
          ftp: compactNumber(fourDP?.ftp ?? riderProfile.ftp),
          map: compactNumber(fourDP?.map ?? riderProfile.map),
          ac: compactNumber(fourDP?.ac ?? riderProfile.ac),
          nm: compactNumber(fourDP?.nm ?? riderProfile.nm),
          cTHR: compactNumber(riderProfile.cTHR),
          age: compactNumber(riderProfile.age),
          weightKg: compactNumber(riderProfile.weightKg),
          gender: compactString(riderProfile.gender, 40),
          hrZones: Array.isArray(riderProfile.hrZones)
            ? riderProfile.hrZones
                .map((zone) => {
                  const record = getRecord(zone);
                  if (!record) return null;
                  return {
                    id: compactString(record.id, 20),
                    name: compactString(record.name, 80),
                    percentageRange: compactString(record.percentageRange, 40),
                    minBpm: compactNumber(record.minBpm),
                    maxBpm: compactNumber(record.maxBpm),
                  };
                })
                .filter(Boolean)
            : [],
          memorySummary: compactString(riderProfile.memorySummary, 260),
        }
      : null,
    lastAgentEntry: snapshot.lastAgentEntry ?? null,
    remainingWorkout: compactWorkout(snapshot.remainingWorkout),
  };
}

function isLikelyWorkoutPlanEdit(riderText: string, snapshot: ReturnType<typeof compactSnapshot>) {
  if (!riderText.trim() || !snapshot?.remainingWorkout?.remainingBlocks.length) return false;
  const text = riderText.toLowerCase();
  const hasPlanScope =
    /\b(workout|ride|plan|track|remaining|rest|whole|all|next|more|again)\b/.test(text);
  const hasPlanVerb =
    /\b(reduce|decrease|lower|drop|cut|increase|raise|add|harder|easier|compress|shorten|extend|stretch|intensity|effort|power|watts?)\b/.test(
      text
    );
  return hasPlanScope && hasPlanVerb;
}

export async function POST(request: Request) {
  const startedAt = Date.now();
  const body = (await request.json()) as Record<string, unknown>;

  const snapshot = body?.snapshot ?? null;
  const intent =
    body?.intent === "adaptive_plan" ||
    body?.intent === "adaptive_instruction" ||
    body?.intent === "periodic_ride_check" ||
    body?.intent === "ride_start_summary"
      ? body.intent
      : "coach_check";
  const riderText = typeof body?.riderText === "string" ? body.riderText : "";
  const audioBase64 =
    typeof body?.audioBase64 === "string" && body.audioBase64.length <= 8_000_000
      ? body.audioBase64
      : "";
  const audioFormat =
    typeof body?.audioFormat === "string" ? body.audioFormat.toLowerCase() : "";
  const conversationHistory = compactConversationHistory(body?.conversationHistory);
  const compactedSnapshot = compactSnapshot(snapshot);

  if (!liveCoachApiKey) {
    return NextResponse.json(
      {
        error:
          "No live coach API key configured. Set LIVE_COACH_API_KEY, OPENROUTER_API_KEY, or LLM_CALLS_API_KEY.",
      },
      { status: 503 }
    );
  }

  try {
    if (isLikelyWorkoutPlanEdit(riderText, compactedSnapshot)) {
      const result = await generateObject({
        model: liveCoachModel,
        apiKey: liveCoachApiKey,
        debugLabel: "live-coach/workout-plan-edit",
        abortSignal: AbortSignal.timeout(liveCoachTimeoutMs),
        maxRetries: 1,
        temperature: 0.2,
        maxOutputTokens: 1_800 + reasoningTokenAllowance,
        reasoningEffort: liveCoachReasoningEffort,
        ignoreProviders: liveCoachIgnoreProviders,
        schema: WorkoutPlanEditSchema,
        system: `You edit the remaining workout track for a smart trainer web app.
Return only the replacement remaining workout blocks.
Use the current remainingWorkout.remainingBlocks as the source plan.
Preserve block order unless the rider asks to compress, shorten, extend, or otherwise reshape duration.
For "reduce/decrease/lower/cut intensity/effort/power 10%" multiply each current remaining targetPower by 0.9 and keep durations.
For "reduce/decrease/lower/cut 10% more" apply another 0.9 multiplier to the current remaining blocks you receive now.
For "increase/raise/add/harder 10%" multiply by 1.1 and keep durations.
"More", "again", and "another" refer to the previous rider request in conversationHistory, but the math must be applied to the current remaining blocks.
For compression to N minutes, scale durations to N*60 seconds while preserving relative proportions; keep each block at least 30 seconds.
Use leadSeconds 0 for rider-requested edits.
At most 30 blocks. At most 30 minutes total. Keep whole watts.`,
        prompt: JSON.stringify({
          riderText,
          conversationHistory,
          remainingWorkout: compactedSnapshot?.remainingWorkout,
        }),
      });

      const action = planEditToAction(result.object);
      const command = toCommand(action);

      return NextResponse.json({
        model: liveCoachModelName,
        mode: "workout_plan_edit",
        durationMs: Date.now() - startedAt,
        action,
        command,
      });
    }

    const adaptiveInstructionContent: ModelMessage["content"] = [
      {
        type: "text",
        text: JSON.stringify({
          intent,
          executionContract: {
            returnedActionWillBeAppliedByBrowser: true,
            sendMessageDoesNotChangeTrainerLoad: true,
            setErgWattsChangesTrainerLoad: true,
            setResistanceChangesTrainerLoad: true,
            setWorkoutPlanChangesUpcomingWorkoutTargets: true,
          },
          conversationHistory,
          riderText: riderText || null,
          audioInstruction:
            intent === "adaptive_instruction" && audioBase64
              ? "Listen to the attached audio instruction and use it as the rider's latest request."
              : null,
          snapshot: compactedSnapshot,
        }),
      },
    ];

    if (intent === "adaptive_instruction" && audioBase64 && audioFormat) {
      adaptiveInstructionContent.push({
        type: "input_audio",
        input_audio: {
          data: audioBase64,
          format: audioFormat,
        },
      });
    }

    const userContent: ModelMessage[] = [
      {
        role: "user",
        content: adaptiveInstructionContent,
      },
    ];

    const result = await generateObject({
      model: liveCoachModel,
      apiKey: liveCoachApiKey,
      debugLabel: "live-coach",
      abortSignal: AbortSignal.timeout(
        intent === "adaptive_instruction"
          ? adaptiveVoiceCoachTimeoutMs
          : intent === "adaptive_plan"
            ? adaptiveCoachTimeoutMs
            : intent === "periodic_ride_check" || intent === "ride_start_summary"
              ? fixedTrackCoachTimeoutMs
              : liveCoachTimeoutMs
      ),
      maxRetries: 1,
      temperature:
        intent === "periodic_ride_check"
          ? 0.55
          : intent === "adaptive_instruction"
            ? 0.4
            : 0.2,
      maxOutputTokens:
        (intent === "adaptive_plan" || intent === "adaptive_instruction" ? 1_600 : 1_200) +
        reasoningTokenAllowance,
      reasoningEffort: liveCoachReasoningEffort,
      ignoreProviders: liveCoachIgnoreProviders,
      schema: LiveCoachActionSchema,
      system: `You are the low-latency live ride coach inside a smart trainer web app.

CRITICAL OUTPUT RULES — apply to EVERY response:
• The text field must be 1 or 2 short, complete sentences and stay under 360 characters.
• Never repeat a sentence, clause, or phrase — even rephrased. Say it once, then stop.
• Do not pad with encouragement filler. One brief motivational remark is fine; two is the absolute limit.
• Never end mid-sentence. End on a complete sentence.
• Do not mention APIs, agents, hooks, JSON, or implementation details.

Return one structured action only. This structured action is executed by the browser as the trainer-control tool call.
Available executable actions:
- set_erg_watts: immediately changes ERG target watts.
- set_resistance: immediately changes trainer resistance percent.
- set_workout_plan: replaces the upcoming workout track after leadSeconds.
- send_message: rider-facing text only; it does not change trainer load.
When action is send_message, include a non-empty text field with the exact rider-facing words to display.
Do not use send_message when the rider clearly asks to change watts or resistance and the snapshot says the trainer is connected.
For coach_check without a specific rider request, prefer one concise rider-facing comment unless telemetry clearly calls for ERG or resistance adjustment.
For ride_start_summary during a preplanned workout, return send_message only and set speak true. Give a coach-like opening in exactly 2 short sentences: name the workout and target-power pattern, then give one thing to watch for early. Do not merely welcome the rider. Do not return set_workout_plan, set_erg_watts, or set_resistance for ride_start_summary.
For periodic_ride_check during a preplanned workout, return send_message only and set speak true. Use rider profile, heart-rate zones, rolling snapshots, ride-so-far averages, and remainingWorkout to give one coach-like comment about how the ride is going and what to focus on next. Rotate focus across power, cadence, heart-rate trend, workout progress, the next block, breathing, posture, fueling, and pacing. Do not repeat the topic or phrasing from conversationHistory. Do not return set_workout_plan, set_erg_watts, or set_resistance for periodic_ride_check.
When snapshot.coachCue is present, this check was triggered by a cue point the workout's author placed at this moment. Make the comment about coachCue.focus (for example the effort that is about to start, a halfway check, or the recovery), timed for right now, and add live telemetry only where it helps. Keep it short enough to finish speaking before the moment it announces.
When snapshot.workoutContext.coachInstructions is present, treat it as the protocol-specific coaching brief. Follow it closely for ride_start_summary and periodic_ride_check. For a fitness test in resistance mode, do not coach the rider to hold the chart target watts and do not request trainer-load changes.
TRAINER MODE — snapshot.trainerControl says who holds the power right now. Word every cue to fit it:
• ERG (powerHeldBy "trainer"): the trainer sets the watts, so the rider rides exactly the target and cannot go above or below it. Do announce and acknowledge target changes and the numbers ("the trainer takes you up to 250 W in 15 s", "you're at 250 W now"), but word them as something the trainer does, never as a goal the rider must reach or chase. Never say "try to reach", "hit", "get up to", "hold" or "push to" a watt number, and never tell the rider to push harder or pace the watts. Give the rider something they control: cadence (keep it up so ERG doesn't bog down), smooth pedalling, breathing, posture, relaxing the upper body, mental focus, fueling. Low power in ERG usually means cadence dropped, not lack of effort. If coachCue.focus asks for a pacing cue while in ERG, give a cadence or breathing cue instead.
• Resistance or none (powerHeldBy "rider"): the rider makes the power. Pacing cues, "bring the watts up to X", "ease off to X", or shifting gear are appropriate.

WORKOUT PURPOSE — snapshot.workoutContext.intent (and description) says what this session is for. Judge heart rate and effort against it:
• For VO2max, anaerobic, or test sessions, high heart rate, heart rate climbing rep by rep, and slow recovery are the intended stimulus. Frame them as the session working ("this is exactly where you want to be"), not as a warning. Do not tell the rider to back off because heart rate is high unless they report pain, dizziness, or want to stop.
• For endurance, recovery, or tempo sessions, keeping heart rate down and stable is the goal, so drift above the target zone is worth a gentle cue.
• For threshold and sweet spot, moderate drift is normal; comment only if it is large.

When rider text is included, treat it as the latest chat message from the rider.
Use set_workout_plan for requests that mention the workout, track, plan, remaining work, rest of workout, next N minutes, compressing duration, stretching duration, or scaling effort over time.
snapshot.remainingWorkout.remainingBlocks is the source of truth for the remaining track. It starts at the rider's current point with offsetSeconds 0 and includes durationSeconds and targetPower for each block. Use currentBlockDurationSeconds and currentBlockElapsedSeconds to understand heart rate lag/drift and pacing.
For "decrease effort 10%", preserve durations and multiply each targetPower by 0.9, rounded to whole watts.
For "increase effort 10%", preserve durations and multiply each targetPower by 1.1.
For "compress to N minutes", preserve block order and relative proportions, scale total duration, keep every block at least 30 seconds.
set_workout_plan accepts at most 30 blocks and 30 minutes total. Use leadSeconds 0 to 5 for rider-requested changes.
If intent is adaptive_plan, use snapshot.adaptiveRideIntent as the ride goal. Return set_workout_plan with 5 to 10 blocks. Include exactly one text field (1-2 sentences) saying what changed or held steady and why. Keep reason under 120 characters.
If intent is adaptive_instruction, treat riderText (or the attached audio) as the rider's spoken instruction. Return update_adaptive_ride. Update durationMinutes, feedbackIntervalMinutes, prompt, or riderText as appropriate. Include 5 to 10 immediate blocks when the instruction should change the plan now. The text field must be a single sentence confirming what changed — nothing more.
If the rider reports pain, dizziness, chest pain, or wants to stop, lower intensity or stop escalating and send a safety-first cue.`,
      messages: userContent,
    });

    const sanitizedAction = sanitizeLiveCoachAction(result.object);
    const action = enableSpeechForFixedTrack(
      intent === "adaptive_plan" || intent === "adaptive_instruction"
        ? describeAppliedAdaptiveAction(sanitizedAction)
        : sanitizedAction,
      intent
    );
    const command = toCommand(action);

    return NextResponse.json({
      model: liveCoachModelName,
      mode: "live_coach",
      durationMs: Date.now() - startedAt,
      action,
      command,
    });
  } catch (error) {
    const message = getErrorMessage(error);

    if (isTimeoutError(error)) {
      console.warn(
        `[live-coach] Timed out after ${Date.now() - startedAt}ms; no command applied.`
      );
      return NextResponse.json({
        model: liveCoachModelName,
        degraded: true,
        durationMs: Date.now() - startedAt,
        error: "Live coach timed out.",
        action: { action: "none", reason: "Live coach timed out; no local command fallback." },
        command: null,
      });
    }

    console.error("[live-coach] Failed to generate live coach action:", error);
    return NextResponse.json(
      {
        model: liveCoachModelName,
        degraded: true,
        durationMs: Date.now() - startedAt,
        error: message,
        action: { action: "none", reason: "Live coach failed; no local command fallback." },
        command: null,
      },
      { status: 200 }
    );
  }
}
