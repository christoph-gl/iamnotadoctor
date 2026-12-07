import { ADAPTIVE_FREERIDE_ID, type Workout, type WorkoutBlock } from "./workouts";

/**
 * What a workout is meant to do, so the live coach and the post-ride summary
 * judge heart rate and effort against the session's purpose. A 4x4 VO2max
 * session is supposed to drive heart rate to its ceiling; an endurance ride
 * is not.
 */
export type WorkoutIntentCategory =
  | "fitness_test"
  | "anaerobic"
  | "vo2max"
  | "threshold"
  | "sweet_spot"
  | "tempo"
  | "endurance"
  | "recovery"
  | "adaptive"
  | "unknown";

export type WorkoutIntent = {
  category: WorkoutIntentCategory;
  /** Short human label, e.g. "VO2max intervals: 4 x 4 min at 120% FTP". */
  label: string;
  /** How heart rate is expected to behave if the session goes as intended. */
  heartRateExpectation: string;
  /** What success looks like for this session. */
  successCriteria: string;
};

export type TrainerModeUsage = {
  ergSeconds: number;
  resistanceSeconds: number;
  noneSeconds: number;
};

/** Workout facts sent with a saved ride so the summary knows the plan. */
export type RideWorkoutContext = {
  workoutId?: string | null;
  description?: string | null;
  kind?: string | null;
  plannedTrainerMode?: "erg" | "resistance" | null;
  intent?: WorkoutIntent | null;
  trainerModeUsage?: TrainerModeUsage | null;
};

const EXPECTATIONS: Record<WorkoutIntentCategory, Omit<WorkoutIntent, "category" | "label">> = {
  fitness_test: {
    heartRateExpectation:
      "Maximal efforts: heart rate climbs to or near its maximum. High heart rate and drift are expected, not a warning sign.",
    successCriteria: "Best possible power for each test effort, paced as the protocol asks.",
  },
  anaerobic: {
    heartRateExpectation:
      "Efforts are too short for heart rate to catch up within one rep; it rises rep by rep and stays high in recoveries. That is expected.",
    successCriteria: "Hit the target power for each short effort and repeat it without fading badly.",
  },
  vo2max: {
    heartRateExpectation:
      "The point is to reach and hold near-maximal heart rate (top zone, roughly 90%+ of max) in the later part of each interval. Heart rate climbing rep by rep, drift within reps and slow recovery between reps are expected and show the session worked; flag them only if power collapsed or the rider reported warning symptoms.",
    successCriteria:
      "Spend as much time as possible near max heart rate / VO2max: complete all reps at target power, ideally with heart rate in the top zone by the second half of each rep.",
  },
  threshold: {
    heartRateExpectation:
      "Heart rate settles around threshold heart rate and creeps up slowly within long reps. Moderate drift is normal; large drift or failing to hold power late is worth noting.",
    successCriteria: "Hold target power steadily for every rep with even pacing.",
  },
  sweet_spot: {
    heartRateExpectation:
      "Heart rate sits just below threshold and drifts a little through each rep. Moderate drift is normal; big drift suggests fatigue, heat or under-fueling.",
    successCriteria: "Hold steady power just under threshold for every rep, without going into the red.",
  },
  tempo: {
    heartRateExpectation: "Heart rate in the tempo zone, fairly stable. Some drift late in the ride is normal.",
    successCriteria: "Steady, controlled tempo power for the planned duration.",
  },
  endurance: {
    heartRateExpectation:
      "Heart rate should stay low and stable (Z2). Here heart-rate drift / aerobic decoupling is a meaningful sign of aerobic fitness or fatigue.",
    successCriteria: "Stay in the endurance zone for the whole ride with little drift.",
  },
  recovery: {
    heartRateExpectation: "Heart rate should stay very low. Anything above Z2 defeats the purpose.",
    successCriteria: "Keep it truly easy.",
  },
  adaptive: {
    heartRateExpectation: "Depends on the rider's adaptive goal; judge heart rate against that goal.",
    successCriteria: "Follow the adaptive goal the rider set.",
  },
  unknown: {
    heartRateExpectation: "Judge heart rate against the planned target powers.",
    successCriteria: "Complete the planned blocks.",
  },
};

function keywordCategory(text: string): WorkoutIntentCategory | null {
  const t = text.toLowerCase();
  if (/\b(ftp|fitness|power[- ]profile|ramp)\s*test\b|\btest\b.*\b(4dp|ftp)\b/.test(t)) return "fitness_test";
  if (/\bvo2|\bv02|\b4\s*[x×]\s*4\b|\bmap\b|norwegian/.test(t)) return "vo2max";
  if (/\banaerobic|\bsprint|\bac efforts?\b|\b30\s*\/\s*30\b|tabata/.test(t)) return "anaerobic";
  if (/\bthreshold|\bover[- ]?unders?\b|\b2\s*[x×]\s*20\b/.test(t)) return "threshold";
  if (/sweet\s*spot/.test(t)) return "sweet_spot";
  if (/\btempo\b/.test(t)) return "tempo";
  if (/\brecovery ride\b|\brecovery spin\b|\beasy spin\b/.test(t)) return "recovery";
  if (/\bendurance\b|\bz2\b|\bzone 2\b|\bbase\b/.test(t)) return "endurance";
  return null;
}

function formatDuration(seconds: number) {
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  if (seconds < 120) return `${seconds} s`;
  return `${Math.round(seconds / 6) / 10} min`;
}

/** Groups consecutive work blocks (>= 85% FTP) into efforts. */
function findEfforts(blocks: WorkoutBlock[], ftp: number) {
  const efforts: { durationSeconds: number; avgPower: number }[] = [];
  let current: { durationSeconds: number; work: number } | null = null;
  for (const block of blocks) {
    if (block.targetPower >= ftp * 0.85) {
      current ??= { durationSeconds: 0, work: 0 };
      current.durationSeconds += block.durationSeconds;
      current.work += block.durationSeconds * block.targetPower;
    } else if (current) {
      efforts.push({ durationSeconds: current.durationSeconds, avgPower: current.work / current.durationSeconds });
      current = null;
    }
  }
  if (current) {
    efforts.push({ durationSeconds: current.durationSeconds, avgPower: current.work / current.durationSeconds });
  }
  return efforts;
}

function categoryFromEffort(effort: { durationSeconds: number; avgPower: number }, ftp: number): WorkoutIntentCategory {
  const ratio = effort.avgPower / ftp;
  if (ratio >= 1.2 && effort.durationSeconds < 150) return "anaerobic";
  if (ratio >= 1.05) return effort.durationSeconds < 90 ? "anaerobic" : "vo2max";
  if (ratio >= 0.95) return "threshold";
  return "sweet_spot";
}

const RANK: WorkoutIntentCategory[] = [
  "recovery",
  "endurance",
  "tempo",
  "sweet_spot",
  "threshold",
  "vo2max",
  "anaerobic",
];

/**
 * Derives the workout's purpose from its name, description and blocks.
 * Name/description keywords win (the author said what it is); otherwise the
 * hardest repeated effort decides.
 */
export function deriveWorkoutIntent(
  workout: Pick<Workout, "name" | "description" | "blocks" | "kind" | "id">,
  ftp: number
): WorkoutIntent {
  const safeFtp = ftp > 0 ? ftp : 200;

  if (workout.id === ADAPTIVE_FREERIDE_ID) {
    return { category: "adaptive", label: "Adaptive ride", ...EXPECTATIONS.adaptive };
  }
  if (workout.kind === "fitness-test") {
    return { category: "fitness_test", label: `Fitness test: ${workout.name}`, ...EXPECTATIONS.fitness_test };
  }

  const efforts = findEfforts(workout.blocks, safeFtp);
  const effortCategories = efforts.map((effort) => categoryFromEffort(effort, safeFtp));
  let blockCategory: WorkoutIntentCategory;
  if (efforts.length > 0) {
    blockCategory = effortCategories.reduce((best, next) =>
      RANK.indexOf(next) > RANK.indexOf(best) ? next : best
    );
  } else {
    const maxPower = Math.max(0, ...workout.blocks.map((block) => block.targetPower));
    blockCategory =
      maxPower >= safeFtp * 0.76 ? "tempo" : maxPower >= safeFtp * 0.56 ? "endurance" : "recovery";
  }

  const category =
    keywordCategory(`${workout.name} ${workout.description ?? ""}`) ?? blockCategory;

  // Describe the main set: the efforts that match the chosen category, or all efforts.
  const mainEfforts = efforts.filter((_, index) => effortCategories[index] === category);
  const described = mainEfforts.length > 0 ? mainEfforts : efforts;
  let label: string;
  const names: Record<WorkoutIntentCategory, string> = {
    fitness_test: "Fitness test",
    anaerobic: "Anaerobic / short hard efforts",
    vo2max: "VO2max intervals",
    threshold: "Threshold intervals",
    sweet_spot: "Sweet spot intervals",
    tempo: "Tempo ride",
    endurance: "Endurance (Z2) ride",
    recovery: "Recovery ride",
    adaptive: "Adaptive ride",
    unknown: "Workout",
  };
  if (described.length > 0) {
    const longest = Math.max(...described.map((effort) => effort.durationSeconds));
    const avgPower = Math.round(
      described.reduce((sum, effort) => sum + effort.avgPower, 0) / described.length
    );
    label = `${names[category]}: ${described.length} x ${formatDuration(longest)} at ~${avgPower} W (${Math.round(
      (avgPower / safeFtp) * 100
    )}% FTP)`;
  } else {
    label = names[category];
  }

  return { category, label, ...EXPECTATIONS[category] };
}
