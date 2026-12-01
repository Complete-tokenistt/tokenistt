/** Shared types and defaults of the runaway-run breaker. */
export type Rule = 'tool_loop' | 'repeat_request' | 'velocity' | 'token_burn' | 'run_cost' | 'run_length' | 'error_storm';
export type Mode = 'off' | 'alert_only' | 'enforce';
export type Thresholds = Record<Rule | 'tool_loop_warn', number | null>;

export interface Settings {
  mode: Mode;
  thresholds: Thresholds;
  cooldownSeconds: number;
}

/** Starting points, not calibrated limits. A threshold of null turns its rule off. */
export const DEFAULT_SETTINGS: Settings = {
  mode: 'alert_only',
  thresholds: {
    tool_loop: 5, tool_loop_warn: 3, repeat_request: 8, velocity: 90, token_burn: 2_000_000, run_cost: 5, run_length: 2000, error_storm: 6,
  },
  cooldownSeconds: 900,
};

/** Velocity and token burn are also counted per virtual key, so changing the run id does not escape them. */
export const KEY_SCOPE_MULTIPLIER = 3;
export const KILL_SECONDS = 86_400;
