// Shapes of the Hevy public API (https://developers.hevy.com/openapi.json).

export type HevyExerciseNote = { id: string; content: string; created_at: string };

export type HevyRepRange = { start: number | null; end: number | null };
export type HevySetType = "normal" | "warmup" | "dropset" | "failure";

export type HevyRoutineSet = {
  index: number;
  type: HevySetType | string;
  weight_kg: number | null;
  reps: number | null;
  rep_range: HevyRepRange | null;
  distance_meters: number | null;
  duration_seconds: number | null;
  custom_metric: number | null;
};

export type HevyRoutineExercise = {
  index: number;
  title: string;
  rest_seconds: number | null;
  /** Deprecated: pinned_notes joined into one string. */
  notes?: string | null;
  pinned_notes: HevyExerciseNote[];
  exercise_template_id: string;
  superset_id: number | null;
  sets: HevyRoutineSet[];
};

export type HevyRoutine = {
  id: string;
  title: string;
  folder_id: number | null;
  /** Present in the PUT schema; GET may omit it. */
  notes?: string | null;
  updated_at: string;
  created_at: string;
  exercises: HevyRoutineExercise[];
};

export type HevyWorkoutSet = {
  index: number;
  type: HevySetType | string;
  weight_kg: number | null;
  reps: number | null;
  distance_meters: number | null;
  duration_seconds: number | null;
  rpe: number | null;
  custom_metric: number | null;
};

export type HevyWorkoutExercise = {
  index: number;
  title: string;
  notes?: string | null;
  pinned_notes: HevyExerciseNote[];
  exercise_template_id: string;
  superset_id: number | null;
  sets: HevyWorkoutSet[];
};

export type HevyWorkout = {
  id: string;
  title: string;
  routine_id: string | null;
  description: string | null;
  start_time: string;
  end_time: string;
  updated_at: string;
  created_at: string;
  exercises: HevyWorkoutExercise[];
};

export type HevyUserInfo = {
  id: string;
  username: string;
  name: string;
  url: string;
  weight_unit: "kg" | "lbs";
  distance_unit: "kilometers" | "miles";
  is_pro: boolean;
};

export type HevyExerciseTemplate = {
  id: string;
  title: string;
  type: string;
  primary_muscle_group: string;
  secondary_muscle_groups: string[];
  equipment: string;
  is_custom: boolean;
  thumbnail_url: string | null;
};

export type HevyHistoryEntry = {
  workout_id: string;
  workout_title: string;
  workout_start_time: string;
  workout_end_time: string;
  exercise_template_id: string;
  weight_kg: number | null;
  reps: number | null;
  distance_meters: number | null;
  duration_seconds: number | null;
  rpe: number | null;
  custom_metric: number | null;
  set_type: string;
};

export type PutRoutineSet = {
  type: HevySetType | string;
  weight_kg: number | null;
  reps: number | null;
  distance_meters: number | null;
  duration_seconds: number | null;
  custom_metric: number | null;
  rep_range: HevyRepRange | null;
};

export type PutRoutineExercise = {
  exercise_template_id: string;
  superset_id: number | null;
  rest_seconds: number | null;
  /** Replaces all notes of the exercise. The deprecated `notes` field is never sent. */
  pinned_notes: { content: string }[];
  sets: PutRoutineSet[];
};

export type PutRoutineBody = {
  routine: {
    title: string;
    folder_id: number | null;
    /** Only present when the source routine carried it (GET omits it; sending null would wipe it). */
    notes?: string | null;
    exercises: PutRoutineExercise[];
  };
};
